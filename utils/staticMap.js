'use strict';

// ─── 軽量化：地図はローカル描画(canvas)せず、外部APIの画像URLをそのまま使う ──
// 旧実装は @napi-rs/canvas + japan.json(GeoJSON) を使ってBotサーバー上で
// 600x600のPNGを毎回ラスタライズしていたため、
//   ①CPU/メモリを消費する（同時に地震が多いと詰まる）
//   ②ネイティブバイナリ(@napi-rs/canvas)がホスト環境によっては読み込めずクラッシュする
//   ③「気象庁API→詳細JSON取得→地図を自前生成→Discordにアップロード」という
//     直列の重い処理が、速報の送信を遅らせる一因になっていた
// という問題があった。
//
// 今回は地図を「自分で描く」のをやめ、Discord Embed の image に
// 外部の静的地図API（Geoapify Static Maps）が生成した画像のURLをそのまま渡す。
// Bot側はURL文字列を組み立てるだけで、画像の取得・デコード・再アップロードは
// 一切行わない（Discordのクライアント側が直接そのURLを読みに行く）ため、
// Bot本体の負荷はほぼゼロになる。
//
// 利用には無料のAPIキーが必要（https://www.geoapify.com/ で取得可能、
// 無料枠: 3,000リクエスト/日）。環境変数 GEOAPIFY_API_KEY に設定してください。
// キー未設定の場合は地図なしで動作を継続します（機能は落ちるが、エラーにはしない）。

const GEOAPIFY_API_KEY = process.env.GEOAPIFY_API_KEY || '';
let warnedNoKey = false;

const INT_ORDER = ['1', '2', '3', '4', '5-', '5+', '6-', '6+', '7'];
function intRank(intStr) {
    const i = INT_ORDER.indexOf(intStr);
    return i === -1 ? -1 : i;
}

/** 震度→マーカー背景色（Geoapifyが受け付けるCSSカラー名 or #RRGGBB、URLエンコード済み） */
function intensityToMarkerColor(intStr) {
    const map = {
        '1': '%23f2f2ff', '2': '%2300aaff', '3': '%230041ff', '4': '%23fae696',
        '5-': '%23ffe600', '5+': '%23ff9900', '6-': '%23ff2800', '6+': '%23a50021', '7': '%23b40068',
    };
    return map[intStr] ?? '%23555555';
}

/** 震度→マーカー内テキストの色（背景色とのコントラストを確保） */
function intensityToTextColor(intStr) {
    const whiteTextInts = ['3', '6-', '6+', '7'];
    return whiteTextInts.includes(intStr) ? '%23ffffff' : '%23000000';
}

/**
 * 観測点を都道府県ごとに間引く（表示数を絞って画像URLを軽量に保つため）
 * map.js にあったオリジナルの間引きロジックを踏襲。
 */
function filterStationsByPrefecture(stations) {
    if (!Array.isArray(stations) || stations.length === 0) return [];

    const groups = new Map();
    for (const st of stations) {
        if (st.lat == null || st.lon == null) continue;
        const key = st.pref ?? `__nopref_${st.lat.toFixed(2)}_${st.lon.toFixed(2)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(st);
    }

    let maxRank = -1;
    for (const st of stations) {
        const r = intRank(st.int);
        if (r > maxRank) maxRank = r;
    }
    const isLarge = maxRank >= intRank('5-');

    const result = [];
    for (const list of groups.values()) {
        const sorted = [...list].sort((a, b) => intRank(b.int) - intRank(a.int));
        const topRank = intRank(sorted[0].int);
        const topStations = sorted.filter(s => intRank(s.int) === topRank);

        if (!isLarge || topStations.length === 1) {
            result.push(sorted[0]);
            continue;
        }

        let bestPair = [topStations[0], topStations[0]];
        let bestDist = -1;
        for (let i = 0; i < topStations.length; i++) {
            for (let j = i + 1; j < topStations.length; j++) {
                const dLat = topStations[i].lat - topStations[j].lat;
                const dLon = topStations[i].lon - topStations[j].lon;
                const dist = dLat * dLat + dLon * dLon;
                if (dist > bestDist) {
                    bestDist = dist;
                    bestPair = [topStations[i], topStations[j]];
                }
            }
        }
        if (bestDist <= 0) {
            result.push(topStations[0]);
        } else {
            result.push(bestPair[0], bestPair[1]);
        }
    }

    return result;
}

/**
 * 震源地点・観測点を重ねた「静的地図」の画像URLを組み立てる（Geoapify Static Maps）。
 * Bot側では画像を一切生成/取得しない。URLを返すだけ。
 *
 * 震源マーカーは赤い十字（type:awesome, icon:cross）、観測点マーカーは
 * 震度ごとに色分けした丸ピンの中に「震度の数字（例: 5-, 6+）」をそのまま
 * テキスト表示する（type:awesome + text）。震源と観測点が近い位置にあっても
 * 形・色・中身の文字がはっきり異なるため、見分けがつかない「2つのピン問題」を防げる。
 *
 * @param {number} centerLat 震源の緯度
 * @param {number} centerLon 震源の経度
 * @param {{lat:number, lon:number, int:string, pref?:string}[]} stations 観測点一覧（任意）
 * @param {number} maxMarkers URLが長くなりすぎないよう、観測点マーカーの最大表示数
 * @returns {string|null} 画像URL。APIキー未設定、または座標が無い場合は null
 */
function buildStaticMapUrl(centerLat, centerLon, stations = [], maxMarkers = 20) {
    if (centerLat == null || centerLon == null) return null;

    if (!GEOAPIFY_API_KEY) {
        if (!warnedNoKey) {
            console.warn('[staticMap] GEOAPIFY_API_KEY が未設定のため、地震速報に地図を添付できません。'
                + ' https://www.geoapify.com/ で無料APIキーを取得し、環境変数 GEOAPIFY_API_KEY に設定してください。');
            warnedNoKey = true;
        }
        return null;
    }

    // 都道府県単位で間引いたうえで、震度が高い観測点を優先して表示する
    // （マーカー数の上限で切り捨てる際、揺れの大きい地点が欠落しないようにするため）
    const filtered = filterStationsByPrefecture(stations)
        .sort((a, b) => intRank(b.int) - intRank(a.int))
        .slice(0, maxMarkers);

    // 震源マーカー（赤い十字）。震源地点であることが一目でわかるよう、観測点とは
    // 形(アイコン)・サイズ・色のすべてを変えている。
    // 注意: `iconType` は Static Maps API の marker 構文には存在しないパラメータ
    // （それは別エンドポイントの Marker Icon API 専用）。これを混ぜると
    // Geoapify側がマーカー定義ごと不正と判断し、リクエスト全体がエラーになる。
    // Static Maps の marker= がサポートするのは:
    //   type, color, size, icon, text, textsize, contentsize,
    //   whitecircle, shadow, shadowcolor, strokecolor, contentcolor のみ。
    const markers = [
        `lonlat:${centerLon},${centerLat};type:awesome;color:%23ee0000;icon:cross;size:50;contentcolor:%23ffffff`
    ];

    // 観測点マーカー：震度ごとに色分けしたピンの中に、震度の数字をそのまま表示する
    for (const st of filtered) {
        if (st.lat == null || st.lon == null) continue;
        const bg = intensityToMarkerColor(st.int);
        const textColor = intensityToTextColor(st.int);
        const label = encodeURIComponent(st.int ?? '?');
        markers.push(
            `lonlat:${st.lon},${st.lat};type:awesome;color:${bg};text:${label};textsize:13;contentcolor:${textColor};whitecircle:no;strokecolor:%23555555;size:34`
        );
    }

    const params = new URLSearchParams({
        style: 'osm-carto',
        width: '700',
        height: '500',
        // scaleFactor:2 でRetina相当の高解像度画像になる。マーカーのsize指定は
        // 「見た目上のサイズ」のままでよく、API側がピクセル密度に応じて自動で
        // 拡大描画してくれるため、マーカーサイズを二重に大きくする必要はない。
        scaleFactor: '2',
        center: `lonlat:${centerLon},${centerLat}`,
        zoom: stations.length > 0 ? '6' : '7',
        apiKey: GEOAPIFY_API_KEY,
    });

    // marker は複数指定するため URLSearchParams ではなく手動で連結
    const markerParam = markers.map(m => `marker=${m}`).join('&');

    return `https://maps.geoapify.com/v1/staticmap?${params.toString()}&${markerParam}`;
}

module.exports = {
    buildStaticMapUrl,
    filterStationsByPrefecture,
};
