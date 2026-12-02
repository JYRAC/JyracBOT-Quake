'use strict';

// ─── 旧実装について ────────────────────────────────────────────
// 以前はここで @napi-rs/canvas + japan.json(GeoJSON) を使い、Bot サーバー上で
// 地図画像をラスタライズして生成していました（重い・native依存でクラッシュしやすい）。
// 現在は utils/staticMap.js が外部の静的地図API（Geoapify）の画像URLを
// 組み立てるだけの軽量な方式に置き換わっています。
// このファイルには、地図描画とは無関係で今も必要な座標パース処理だけを残しています。

/**
 * ISO6709形式の座標文字列をパースする
 * 例: "+35.6+139.7-10000/" → { lat: 35.6, lon: 139.7, depthKm: 10 }
 * @returns {{ lat: number, lon: number, depthKm: number } | null}
 */
function parseISO6709(coordinate) {
    if (!coordinate) return null;
    const parts = coordinate.replace('/', '').split(/(?=[+-])/).filter(s => s !== '');
    if (parts.length < 2) return null;
    const lat = parseFloat(parts[0]);
    const lon = parseFloat(parts[1]);
    let depthKm = 0;
    if (parts.length >= 3) {
        const depthRaw = parseFloat(parts[2]);
        depthKm = Math.abs(depthRaw / 1000);
    }
    if (isNaN(lat) || isNaN(lon)) return null;
    return { lat, lon, depthKm };
}

module.exports = {
    parseISO6709,
};
