'use strict';

const { EmbedBuilder } = require('discord.js');
const { parseISO6709 } = require('./map');
const { buildStaticMapUrl } = require('./staticMap');

// ネットワークが混雑している（＝大地震直後で気象庁サーバーが重い）ときに
// 1件の取得待ちでポーリング全体が詰まらないよう、HTTP取得にはタイムアウトを設ける
const FETCH_TIMEOUT_MS = 8_000;
async function fetchWithTimeout(url, opts = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        return await fetch(url, { ...opts, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

// ─── 震度速報専用 都道府県コード対応表 ─────────────────────────
// 気象庁 list.json の item.int[].code（2桁固定）→ 都道府県名
// （気象庁防災情報で使われる固定コードのため、変更されない前提でハードコード）
const PREF_CODE_MAP = {
    '01': '北海道',   '02': '青森県',   '03': '岩手県',   '04': '宮城県',
    '05': '秋田県',   '06': '山形県',   '07': '福島県',   '08': '茨城県',
    '09': '栃木県',   '10': '群馬県',   '11': '埼玉県',   '12': '千葉県',
    '13': '東京都',   '14': '神奈川県', '15': '新潟県',   '16': '富山県',
    '17': '石川県',   '18': '福井県',   '19': '山梨県',   '20': '長野県',
    '21': '岐阜県',   '22': '静岡県',   '23': '愛知県',   '24': '三重県',
    '25': '滋賀県',   '26': '京都府',   '27': '大阪府',   '28': '兵庫県',
    '29': '奈良県',   '30': '和歌山県', '31': '鳥取県',   '32': '島根県',
    '33': '岡山県',   '34': '広島県',   '35': '山口県',   '36': '徳島県',
    '37': '香川県',   '38': '愛媛県',   '39': '高知県',   '40': '福岡県',
    '41': '佐賀県',   '42': '長崎県',   '43': '熊本県',   '44': '大分県',
    '45': '宮崎県',   '46': '鹿児島県', '47': '沖縄県',
};

/**
 * 震度速報の都道府県コードを都道府県名に変換する
 * 対応表にないコードの場合はコードそのものを返す（フォールバック）
 */
function prefNameFromCode(code) {
    return PREF_CODE_MAP[code] ?? `地域コード${code}`;
}

// ─── 震度表示ヘルパー ──────────────────────────────────────────

/**
 * 震度文字列を日本語表記に変換する（例: '5-' → '5弱'）
 */
function formatIntensity(intStr) {
    if (!intStr) return '不明';
    return intStr.replace('-', '弱').replace('+', '強');
}

/**
 * 震度文字列をDiscord Embed用カラーコードに変換する
 */
function intensityToColor(intStr) {
    const colorMap = {
        '1': 0xf2f2ff, '2': 0x00aaff, '3': 0x0041ff, '4': 0xfae696,
        '5-': 0xffe600, '5+': 0xff9900, '6-': 0xff2800, '6+': 0xa50021, '7': 0xb40068,
    };
    return colorMap[intStr] ?? 0x5555ff;
}

// ─── Embed生成 ────────────────────────────────────────────────

/**
 * 気象庁 震源・震度情報 Body から EmbedBuilder を生成する
 * @returns {{ embed: EmbedBuilder, coord: object|null }}
 */
function buildJMAQuakeEmbed(detail, title) {
    const eq = detail.Earthquake ?? {};
    const hypo = eq.Hypocenter?.Area ?? {};
    const coord = parseISO6709(hypo.Coordinate);

    const maxInt = detail.Intensity?.Observation?.MaxInt ?? null;
    const color = maxInt ? intensityToColor(maxInt) : 0x5555ff;

    const originTime = eq.OriginTime ? new Date(eq.OriginTime) : null;
    const originTs = originTime ? Math.floor(originTime.getTime() / 1000) : null;
    const originStr = originTs ? `<t:${originTs}:F>` : '不明';

    const mag = eq.Magnitude ?? '不明';
    const depthStr = coord
        ? (coord.depthKm === 0 ? 'ごく浅い' : `${coord.depthKm} km`)
        : '不明';

    const embed = new EmbedBuilder()
        .setTitle(`🌏 ${title ?? '地震情報'}`)
        .setColor(color)
        .addFields(
            { name: '震源地',       value: hypo.Name ?? '不明',                       inline: true },
            { name: '最大震度',     value: maxInt ? `震度 ${formatIntensity(maxInt)}` : '不明', inline: true },
            { name: 'マグニチュード', value: `M${mag}`,                              inline: true },
            { name: '深さ',         value: depthStr,                                 inline: true },
            { name: '発生時刻',     value: originStr,                                inline: false },
        )
        .setTimestamp()
        .setFooter({ text: '気象庁 地震情報' });

    const tsunamiText = detail.Comments?.ForecastComment?.Text ?? '';
    if (tsunamiText.includes('津波')) {
        const isTsunamiDanger = !tsunamiText.includes('心配はありません');
        embed.addFields({
            name: isTsunamiDanger ? '🌊 津波情報' : '🌊 津波',
            value: tsunamiText.split('\n')[0].slice(0, 200),
            inline: false
        });
    }

    // 各地の震度を Area（地方）単位で細かく表示する
    // 構造: Pref > Area > City。Area.MaxInt を使い「〇〇県〇〇部」単位で表示する
    const prefs = detail.Intensity?.Observation?.Pref ?? [];
    const SHOW_THRESHOLD = ['3', '4', '5-', '5+', '6-', '6+', '7'];
    const INT_ORDER_DESC = ['7', '6+', '6-', '5+', '5-', '4', '3', '2', '1'];

    // Area（地方）ごとに最大震度と名称を収集
    const areaRows = [];
    for (const pref of prefs) {
        for (const area of pref.Area ?? []) {
            if (!SHOW_THRESHOLD.includes(area.MaxInt)) continue;
            areaRows.push({
                int:  area.MaxInt,
                name: `${pref.Name} ${area.Name}`,  // 例: 宮城県 北部
            });
        }
    }
    areaRows.sort((a, b) => INT_ORDER_DESC.indexOf(a.int) - INT_ORDER_DESC.indexOf(b.int));

    if (areaRows.length > 0) {
        // 震度ごとにグルーピングして表示（例: 震度5弱: 宮城県 北部 / 福島県 北部）
        const grouped = new Map();
        for (const row of areaRows) {
            const label = `震度${formatIntensity(row.int)}`;
            if (!grouped.has(label)) grouped.set(label, []);
            grouped.get(label).push(row.name);
        }
        const areaText = [...grouped.entries()]
            .map(([label, names]) => `**${label}**\n${names.join('  /  ')}`)
            .join('\n');

        embed.addFields({
            name: '各地の震度（震度3以上）',
            value: areaText.slice(0, 1024),
            inline: false
        });
    }

    return { embed, coord };
}

/**
 * 気象庁 震源・震度情報 Body から観測点リストを抽出する
 * 都道府県名(pref)も付与し、後段の絞り込み処理(map.js)で利用する
 */
function extractStationsFromJMA(detail) {
    const stations = [];
    const prefs = detail.Intensity?.Observation?.Pref ?? [];
    for (const pref of prefs) {
        for (const area of pref.Area ?? []) {
            for (const city of area.City ?? []) {
                for (const st of city.IntensityStation ?? []) {
                    if (st.latlon?.lat != null && st.latlon?.lon != null) {
                        stations.push({
                            lat: st.latlon.lat,
                            lon: st.latlon.lon,
                            int: st.Int,
                            pref: pref.Name ?? null, // 都道府県名を保持
                        });
                    }
                }
            }
        }
    }
    return stations;
}

// ─── 地震情報ポーリング ────────────────────────────────────────

/**
 * EEW（緊急地震速報）の予測震度スケール値（数値）を日本語テキストに変換する
 * P2P地震情報 API は整数部のみ有効な小数で返すため Math.floor で丸める
 */
function eewScaleToText(scale) {
    const n = Math.floor(scale);
    const map = {
        '-1': '不明', 0: '震度0', 10: '震度1', 20: '震度2', 30: '震度3',
        40: '震度4', 45: '震度5弱', 50: '震度5強',
        55: '震度6弱', 60: '震度6強', 70: '震度7', 99: '震度7程度以上',
    };
    return map[n] ?? `震度不明(${n})`;
}

/**
 * 気象庁地震情報の HTTPポーリングを開始する（30秒間隔）
 * @param {import('discord.js').Client} client
 * @param {import('firebase-admin').firestore.Firestore} db
 */
function startEarthquakeMonitor(client, db) {
    const LIST_URL    = 'https://www.jma.go.jp/bosai/quake/data/list.json';
    const DETAIL_BASE = 'https://www.jma.go.jp/bosai/quake/data/';
    const EEW_URL     = 'https://api.p2pquake.net/v2/history?codes=556&limit=10';

    // ── ポーリング間隔 ──────────────────────────────────────────
    // list.json / EEW の history は数十KB程度の軽量なJSONで、気象庁・P2P地震情報
    // どちらも高頻度アクセスを許容している（EEWは速報性が命なので特に短く）。
    // 以前は両方とも30秒間隔だったため、報の発生から気付くまでに平均で
    // 最大30秒前後のロスがあり、これが「検知時刻から2分遅れて届く」という
    // 体感遅延の主な原因の一つだった（残りは旧実装が詳細JSON取得＆地図生成を
    // 待ってから送信していたこと。これは上の震度速報ブロック・staticMap.js側の
    // 変更で解消済み）。
    const LIST_POLL_INTERVAL = 10_000; // 震度速報・震源情報・確定報の検知間隔
    const EEW_POLL_INTERVAL  = 5_000;  // 緊急地震速報は最優先で短く

    const startedAt = Date.now();
    const seenIds = new Set();

    // ── 既送信イベントの永続化（再起動をまたいで重複送信を防ぐ）────
    // Bot が再起動しても、気象庁側で report の更新時刻（rdt）が
    // 更新され続ける限り「起動前より新しい」と判定されてしまい、
    // 過去に送信済みの地震情報が再送されることがあった。
    // これを防ぐため、送信済みキーを Firestore に永続化し、
    // 起動時に読み込んでおく。
    const SEEN_COLLECTION = 'earthquake_sent_events';
    const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7日間保持

    async function loadSeenIds() {
        try {
            const cutoff = Date.now() - SEEN_TTL_MS;
            const snap = await db.collection(SEEN_COLLECTION).get();
            const staleDocs = [];
            snap.forEach(doc => {
                const data = doc.data();
                if ((data.sentAt ?? 0) < cutoff) {
                    staleDocs.push(doc.ref);
                } else {
                    seenIds.add(doc.id);
                }
            });
            // 古い記録は掃除しておく（コレクションの肥大化防止）
            for (const ref of staleDocs) {
                await ref.delete().catch(() => {});
            }
            console.log(`[地震監視] 送信済みイベント ${seenIds.size} 件を読み込みました`);
        } catch (e) {
            console.error('[地震監視] 送信済みイベントの読み込みに失敗しました:', e.message);
        }
    }

    async function markSeen(key) {
        seenIds.add(key);
        try {
            await db.collection(SEEN_COLLECTION).doc(key).set({ sentAt: Date.now() });
        } catch (e) {
            console.error('[地震監視] 送信済みイベントの保存に失敗しました:', e.message);
        }
    }

    async function getNotifyChannels() {
        const snap = await db.collection('earthquake_settings').get();
        return snap.docs.map(d => d.data().channelId).filter(Boolean);
    }

    async function sendToChannels(payload) {
        const channelIds = await getNotifyChannels();
        for (const channelId of channelIds) {
            const ch = await client.channels.fetch(channelId).catch(() => null);
            if (!ch) continue;
            await ch.send(payload).catch(console.error);
        }
    }

    // ── EEW（緊急地震速報）ポーリング ──────────────────────────
    async function pollEEW() {
        try {
            const res = await fetchWithTimeout(EEW_URL, {
                headers: { 'User-Agent': 'JYRACDiscordBot/1.0' }
            });
            if (!res.ok) return;
            const list = await res.json();

            for (const item of list) {
                // 受信日時が Bot 起動前ならスキップ
                const itemTime = item.time ? new Date(item.time.replace(/\//g, '-')).getTime() : 0;
                if (itemTime < startedAt) continue;

                // 重複チェック: eventId + serial（報数）で一意に識別
                const eventId = item.issue?.eventId ?? '';
                const serial  = item.issue?.serial  ?? '0';
                const eewKey  = `eew_${eventId}_${serial}`;
                if (seenIds.has(eewKey)) continue;
                await markSeen(eewKey);

                // テスト報は無視
                if (item.test) continue;
                // 取消の場合は取消通知を出す
                if (item.cancelled) {
                    const cancelEmbed = new EmbedBuilder()
                        .setTitle('🚫 緊急地震速報 取消')
                        .setColor(0x808080)
                        .setDescription('先ほどの緊急地震速報は取り消されました。')
                        .setTimestamp()
                        .setFooter({ text: '気象庁 緊急地震速報' });
                    await sendToChannels({ embeds: [cancelEmbed] });
                    continue;
                }

                const eq       = item.earthquake ?? {};
                const hypo     = eq.hypocenter   ?? {};
                const areas    = item.areas       ?? [];
                const serialNo = parseInt(serial, 10);

                // 警報対象地域（kindCode 10/11/19 のどれでも対象地域として表示）
                const warningAreas = areas.filter(a => a.kindCode != null);
                // 警報対象地域を都道府県（pref）でグルーピングして表示
                const prefMap = new Map();
                for (const a of warningAreas) {
                    const pref = a.pref ?? '不明';
                    if (!prefMap.has(pref)) prefMap.set(pref, []);
                    prefMap.get(pref).push(a.name);
                }
                const areaText = prefMap.size > 0
                    ? [...prefMap.entries()].map(([pref, names]) => `${pref}: ${names.join('・')}`).join('\n')
                    : '情報なし';

                // 全 area の最大予測震度（scaleFrom の最大値）
                const maxScale = areas.reduce((max, a) => Math.max(max, a.scaleFrom ?? -1), -1);
                const maxScaleText = maxScale >= 0 ? eewScaleToText(maxScale) : '不明';
                const color = maxScale >= 0 ? intensityToColor(
                    {10:'1',20:'2',30:'3',40:'4',45:'5-',50:'5+',55:'6-',60:'6+',70:'7',99:'7'}[maxScale] ?? '1'
                ) : 0xff0000;

                const issueTs = item.issue?.time
                    ? Math.floor(new Date(item.issue.time.replace(/\//g, '-')).getTime() / 1000)
                    : null;
                const issueTsStr = issueTs ? `<t:${issueTs}:F>` : '不明';

                const depthStr = hypo.depth != null && hypo.depth >= 0
                    ? (hypo.depth === 0 ? 'ごく浅い' : `${Math.floor(hypo.depth)} km`)
                    : '不明';

                const embed = new EmbedBuilder()
                    .setTitle(`🚨 緊急地震速報（警報）第${serialNo}報`)
                    .setColor(color)
                    .addFields(
                        { name: '震央',         value: hypo.name    ?? '不明',           inline: true },
                        { name: '深さ',         value: depthStr,                         inline: true },
                        { name: 'マグニチュード', value: hypo.magnitude != null && hypo.magnitude >= 0 ? `M${hypo.magnitude}` : '不明', inline: true },
                        { name: '最大予測震度', value: maxScaleText,                      inline: true },
                        { name: '発表時刻',     value: issueTsStr,                       inline: false },
                        { name: '警報対象の地域', value: areaText.slice(0, 1024),         inline: false },
                    )
                    .setTimestamp()
                    .setFooter({ text: '気象庁 緊急地震速報' });

                await sendToChannels({ embeds: [embed] });
                console.log(`[EEW] 第${serialNo}報 ${hypo.name ?? '不明'} M${hypo.magnitude} 最大予測震度${maxScaleText}`);
            }
        } catch (err) {
            console.error('[EEW監視] ポーリングエラー:', err.message);
        }
    }

    // ── 地震情報（確定）ポーリング ─────────────────────────────
    async function poll() {
        try {
            const res = await fetchWithTimeout(LIST_URL, {
                headers: { 'User-Agent': 'JYRACDiscordBot/1.0' }
            });
            if (!res.ok) return;
            const list = await res.json();

            for (const item of list) {
                const itemTime = item.rdt ? new Date(item.rdt).getTime() : 0;
                if (itemTime < startedAt) continue;

                const ttl = item.ttl ?? '';
                const eid = item.eid ?? item.ctt ?? '';
                const uniqueKey = `${eid}_${ttl}`;

                if (seenIds.has(uniqueKey)) continue;
                await markSeen(uniqueKey);

                // ── 震源・震度情報（確定報）────────────────────────
                if (ttl === '震源・震度情報' && item.json) {
                    try {
                        const detailRes = await fetchWithTimeout(`${DETAIL_BASE}${item.json}`, {
                            headers: { 'User-Agent': 'JYRACDiscordBot/1.0' }
                        });
                        if (!detailRes.ok) continue;
                        const detail = await detailRes.json();
                        const body = detail.Body;
                        if (!body) continue;

                        const { embed, coord } = buildJMAQuakeEmbed(body, detail.Head?.Title);
                        const stations = extractStationsFromJMA(body);
                        const payload = { embeds: [embed] };

                        if (coord) {
                            // 旧実装: ここでcanvas地図を自前生成してファイル添付していたため重かった。
                            // 現在はURLを組み立てるだけ（Bot側での画像取得・処理は無し）。
                            const mapUrl = buildStaticMapUrl(coord.lat, coord.lon, stations);
                            if (mapUrl) embed.setImage(mapUrl);
                        }

                        await sendToChannels(payload);
                        console.log(`[地震通知] ${item.anm ?? '不明'} M${item.mag} 震度${item.maxi ?? '?'}`);
                    } catch (e) {
                        console.error('[地震通知] 個別JSON取得エラー:', e.message);
                    }
                }

                // ── 震度速報 ────────────────────────────────────────
                // 気象庁は 震度速報(第1報) → 震源に関する情報 → 震源・震度情報(確定報)
                // の順で「段階的に」情報を出す。以前の実装は、第1報の時点で
                // 「詳細JSON(item.json)を取得し終わるまで」Discordへの送信自体を
                // 待ってしまっており、これが体感2分前後の遅延の主因になっていた
                // （気象庁側が混雑している直後は detail fetch 自体が数十秒かかることもある）。
                //
                // 今回の変更: まず list.json だけで分かる情報（都道府県レベル）で
                // "即座に" 第1報を送信し、詳細JSON は送信後に非同期で取得して
                // 届き次第「続報」として地方(Area)レベルの詳細を別メッセージで追送する。
                if (ttl === '震度速報') {
                    const maxi = item.maxi;
                    if (!maxi) continue;

                    const threshold = ['3', '4', '5-', '5+', '6-', '6+', '7'];
                    if (!threshold.includes(maxi)) continue;

                    const color = intensityToColor(maxi);
                    const arrivalTs = item.at ? Math.floor(new Date(item.at).getTime() / 1000) : null;
                    const arrivalStr = arrivalTs ? `<t:${arrivalTs}:F>` : '不明';

                    const INT_ORDER_FB = ['1', '2', '3', '4', '5-', '5+', '6-', '6+', '7'];
                    const prefLines = (item.int ?? [])
                        .filter(p => threshold.includes(p.maxi))
                        .sort((a, b) => INT_ORDER_FB.indexOf(b.maxi) - INT_ORDER_FB.indexOf(a.maxi))
                        .map(p => `震度${formatIntensity(p.maxi)}: ${prefNameFromCode(p.code)}`)
                        .join('\n');

                    // ── 第1報：即時送信（list.json の情報のみ。追加のHTTP取得は待たない）──
                    const firstEmbed = new EmbedBuilder()
                        .setTitle('⚡ 震度速報（第1報）')
                        .setColor(color)
                        .setDescription('**速報のため震源情報は含まれません。続報をお待ちください。**')
                        .addFields(
                            { name: '最大震度', value: `震度 ${formatIntensity(maxi)}`, inline: true },
                            { name: '検知時刻', value: arrivalStr,                       inline: true },
                        )
                        .setTimestamp()
                        .setFooter({ text: '気象庁 震度速報' });
                    if (prefLines) {
                        firstEmbed.addFields({ name: '観測地域（都道府県）', value: prefLines.slice(0, 1024), inline: false });
                    }

                    await sendToChannels({ embeds: [firstEmbed] });
                    console.log(`[震度速報] 第1報 即時送信 最大震度${maxi}`);

                    // ── 続報：地方(Area)レベルの詳細。ここは待たずに裏で処理する ──
                    // ポーリングループ自体をブロックしないよう await しない（fire-and-forget）。
                    if (item.json) {
                        (async () => {
                            try {
                                const detailRes = await fetchWithTimeout(`${DETAIL_BASE}${item.json}`, {
                                    headers: { 'User-Agent': 'JYRACDiscordBot/1.0' }
                                });
                                if (!detailRes.ok) return;
                                const detail = await detailRes.json();
                                const prefs = detail.Body?.Intensity?.Observation?.Pref ?? [];
                                const SHOW_TH = ['3', '4', '5-', '5+', '6-', '6+', '7'];
                                const INT_ORD = ['7', '6+', '6-', '5+', '5-', '4', '3'];

                                const areaRows = [];
                                for (const pref of prefs) {
                                    for (const area of pref.Area ?? []) {
                                        if (!SHOW_TH.includes(area.MaxInt)) continue;
                                        areaRows.push({
                                            int:  area.MaxInt,
                                            name: `${pref.Name} ${area.Name}`,
                                        });
                                    }
                                }
                                areaRows.sort((a, b) => INT_ORD.indexOf(a.int) - INT_ORD.indexOf(b.int));
                                if (areaRows.length === 0) return;

                                const grouped = new Map();
                                for (const row of areaRows) {
                                    const label = `震度${formatIntensity(row.int)}`;
                                    if (!grouped.has(label)) grouped.set(label, []);
                                    grouped.get(label).push(row.name);
                                }
                                const areaText = [...grouped.entries()]
                                    .map(([label, names]) => `**${label}**\n${names.join('  /  ')}`)
                                    .join('\n');

                                const followEmbed = new EmbedBuilder()
                                    .setTitle('⚡ 震度速報（続報・詳細）')
                                    .setColor(color)
                                    .setDescription('第1報を補足する詳細情報です。')
                                    .addFields({ name: '観測地域（震度3以上・地方単位）', value: areaText.slice(0, 1024), inline: false })
                                    .setTimestamp()
                                    .setFooter({ text: '気象庁 震度速報（詳細）' });

                                await sendToChannels({ embeds: [followEmbed] });
                                console.log(`[震度速報] 続報(詳細) 送信完了 最大震度${maxi}`);
                            } catch (e) {
                                // 詳細取得に失敗しても第1報は既に送信済みなので、ログのみ出して黙って諦める
                                console.error('[震度速報] 続報(詳細)の取得に失敗:', e.message);
                            }
                        })();
                    }
                }

                // ── 震源に関する情報 ────────────────────────────────
                if (ttl === '震源に関する情報' && item.json) {
                    try {
                        const detailRes = await fetchWithTimeout(`${DETAIL_BASE}${item.json}`, {
                            headers: { 'User-Agent': 'JYRACDiscordBot/1.0' }
                        });
                        if (!detailRes.ok) continue;
                        const detail = await detailRes.json();
                        const eq = detail.Body?.Earthquake ?? {};
                        const hypo = eq.Hypocenter?.Area ?? {};
                        const coord = parseISO6709(hypo.Coordinate);
                        const originTs = eq.OriginTime
                            ? Math.floor(new Date(eq.OriginTime).getTime() / 1000)
                            : null;
                        const tsunamiText = detail.Body?.Comments?.ForecastComment?.Text ?? '';

                        const embed = new EmbedBuilder()
                            .setTitle('📍 震源に関する情報')
                            .setColor(0x5599ff)
                            .addFields(
                                { name: '震源地',       value: hypo.Name ?? '不明',                          inline: true },
                                { name: 'マグニチュード', value: `M${eq.Magnitude ?? '不明'}`,               inline: true },
                                { name: '深さ',         value: coord ? (coord.depthKm === 0 ? 'ごく浅い' : `${coord.depthKm} km`) : '不明', inline: true },
                                { name: '発生時刻',     value: originTs ? `<t:${originTs}:F>` : '不明',     inline: false },
                            )
                            .setTimestamp()
                            .setFooter({ text: '気象庁 震源情報（震度情報は後続の震源・震度情報を参照）' });

                        if (tsunamiText) {
                            embed.addFields({ name: '🌊 津波', value: tsunamiText.split('\n')[0].slice(0, 200), inline: false });
                        }

                        const payload = { embeds: [embed] };
                        if (coord) {
                            const mapUrl = buildStaticMapUrl(coord.lat, coord.lon, []);
                            if (mapUrl) embed.setImage(mapUrl);
                        }

                        await sendToChannels(payload);
                        console.log(`[震源情報] ${hypo.Name ?? '不明'} M${eq.Magnitude}`);
                    } catch (e) {
                        console.error('[震源情報] エラー:', e.message);
                    }
                }
            }
        } catch (err) {
            console.error('[地震監視] ポーリングエラー:', err.message);
        }
    }

    (async () => {
        await loadSeenIds();
        console.log(`[地震監視] 気象庁API HTTPポーリング開始 (${LIST_POLL_INTERVAL / 1000}秒間隔)`);
        console.log(`[EEW監視] P2P地震情報API HTTPポーリング開始 (${EEW_POLL_INTERVAL / 1000}秒間隔)`);
        poll();
        pollEEW();
        setInterval(poll,    LIST_POLL_INTERVAL);
        setInterval(pollEEW, EEW_POLL_INTERVAL);
    })();
}

module.exports = {
    formatIntensity,
    intensityToColor,
    prefNameFromCode,
    eewScaleToText,
    buildJMAQuakeEmbed,
    extractStationsFromJMA,
    startEarthquakeMonitor,
};
