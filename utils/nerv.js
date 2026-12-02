'use strict';

const { EmbedBuilder } = require('discord.js');

const FEED_URL = 'https://unnerv.jp/@un_nerv.rss';
const POLL_INTERVAL = 60_000;
const SEEN_COLLECTION = 'nerv_sent_events';
const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const PREFECTURES = [
    '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県',
    '埼玉県', '千葉県', '東京都', '神奈川県', '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県',
    '岐阜県', '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
    '鳥取県', '島根県', '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県',
    '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
];

/** NERVは北海道・沖縄などを「〇〇地方」単位で発表するため、都道府県名との対応表を持つ */
const REGION_ALIASES = {
    '北海道': ['宗谷', '上川', '留萌', '網走', '北見', '紋別', '釧路', '根室', '十勝', '胆振', '日高', '石狩', '空知', '後志', '渡島', '檜山'],
    '沖縄県': ['沖縄本島', '大東島', '宮古島', '八重山'],
    '鹿児島県': ['奄美'],
};

// ─── RSS 取得・解析 ────────────────────────────────────────────

function decodeEntities(s) {
    return s
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&amp;/g, '&');
}

function pickTag(xml, tag) {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
    return m ? m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '') : '';
}

/** RSS の XML 文字列 → 投稿オブジェクトの配列（新しい順） */
function parseFeed(xml) {
    const items = [];
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const block = m[1];
        const link = decodeEntities(pickTag(block, 'link')).trim();
        const html = decodeEntities(pickTag(block, 'description'));

        const tags = [...html.matchAll(/rel="tag">#<span>([^<]+)<\/span>/g)].map(t => decodeEntities(t[1]));
        const text = decodeEntities(
            html
                .replace(/<a [^>]*rel="tag"[^>]*>[\s\S]*?<\/a>/g, '') // ハッシュタグは tags に分離
                .replace(/<br\s*\/?>/g, '\n')
                .replace(/<\/p>\s*<p>/g, '\n\n')
                .replace(/<[^>]+>/g, '')
        ).split('\n').map(l => l.trim()).join('\n').trim();

        const [first, ...rest] = text.split('\n');
        const image = (/<enclosure url="([^"]+)"[^>]*type="image\//.exec(block) ?? [])[1] ?? null;
        const time = new Date(pickTag(block, 'pubDate').trim());

        items.push({
            id: link.split('/').pop(),
            link,
            title: first ?? '',
            body: rest.join('\n').trim(),
            tags,
            image,
            time: isNaN(time) ? new Date() : time,
        });
    }
    return items;
}

async function fetchNervItems() {
    const res = await fetch(FEED_URL, {
        headers: { 'User-Agent': 'JyracBOT/1.0', Accept: 'application/rss+xml, application/xml' },
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseFeed(await res.text());
}

// ─── 検索 ──────────────────────────────────────────────────────

/** 「東京」「東京都」のような入力を正式な都道府県名に正規化する（該当なしなら null） */
function normalizePrefecture(input) {
    const q = input.trim();
    if (PREFECTURES.includes(q)) return q;
    if (q === '京都') return '京都府';
    return PREFECTURES.find(p => p.slice(0, -1) === q) ?? null;
}

/**
 * 都道府県名（または地方名などの自由語）に一致する投稿だけに絞る
 * @returns {{ matched: object[], label: string }}
 */
function searchByPrefecture(items, input) {
    const pref = normalizePrefecture(input);
    if (!pref) {
        const q = input.trim();
        return { label: q, matched: items.filter(i => i.tags.some(t => t.includes(q)) || i.title.includes(q) || i.body.includes(q)) };
    }
    const regions = REGION_ALIASES[pref] ?? [];
    const matched = items.filter(i =>
        i.tags.includes(pref) ||
        i.title.includes(`【${pref} `) ||
        (regions.length > 0 && i.tags.some(t => regions.some(r => t.includes(r))))
    );
    return { label: pref, matched };
}

// ─── Embed ─────────────────────────────────────────────────────

function nervColor(title) {
    if (/緊急地震速報|特別警報|噴火速報|大津波警報/.test(title)) return 0xFF2800;
    if (/警報/.test(title) && !/注意報/.test(title.replace(/警報・注意報/, ''))) return 0xFF9900;
    if (/地震/.test(title)) return 0x5599FF;
    if (/台風/.test(title)) return 0x00AAAA;
    if (/火山|噴火/.test(title)) return 0x9B59B6;
    return 0x3498DB;
}

function buildNervEmbed(item) {
    const embed = new EmbedBuilder()
        .setTitle(item.title.slice(0, 256) || '特務機関NERV')
        .setURL(item.link)
        .setColor(nervColor(item.title))
        .setTimestamp(item.time)
        .setFooter({ text: '特務機関NERV (@UN_NERV)' });
    if (item.body) embed.setDescription(item.body.slice(0, 4000));
    if (item.tags.length) embed.addFields({ name: '地域・種別', value: item.tags.map(t => `#${t}`).join(' ').slice(0, 1000) });
    if (item.image) embed.setImage(item.image);
    return embed;
}

// ─── 自動通知（/weather-setup で設定したチャンネルへ） ─────────

function startNervMonitor(client, db) {
    const startedAt = Date.now();
    const seen = new Set();
    let running = false;

    async function loadSeen() {
        try {
            const cutoff = Date.now() - SEEN_TTL_MS;
            const snap = await db.collection(SEEN_COLLECTION).get();
            for (const doc of snap.docs) {
                if ((doc.data().sentAt ?? 0) < cutoff) await doc.ref.delete().catch(() => {});
                else seen.add(doc.id);
            }
            console.log(`[NERV監視] 送信済み ${seen.size} 件を読み込みました`);
        } catch (e) {
            console.error('[NERV監視] 送信済みの読み込み失敗:', e.message);
        }
    }

    async function markSeen(id) {
        seen.add(id);
        await db.collection(SEEN_COLLECTION).doc(id).set({ sentAt: Date.now() }).catch(() => {});
    }

    async function poll() {
        if (running) return;
        running = true;
        try {
            const items = await fetchNervItems();
            // 起動後に投稿された未送信のものだけを、古い順に送る
            const fresh = items
                .filter(i => i.id && !seen.has(i.id) && i.time.getTime() >= startedAt)
                .reverse();
            if (fresh.length === 0) return;

            const settings = await db.collection('weather_settings').get();
            for (const item of fresh) {
                const embed = buildNervEmbed(item);
                for (const doc of settings.docs) {
                    const channel = await client.channels.fetch(doc.data().channelId).catch(() => null);
                    if (channel?.isTextBased()) await channel.send({ embeds: [embed] }).catch(e =>
                        console.error(`[NERV監視] 送信失敗 (guild ${doc.id}):`, e.message));
                }
                await markSeen(item.id);
            }
        } catch (e) {
            console.error('[NERV監視] 取得エラー:', e.message);
        } finally {
            running = false;
        }
    }

    loadSeen().then(() => {
        poll();
        setInterval(poll, POLL_INTERVAL);
    });
}

module.exports = {
    FEED_URL, parseFeed, fetchNervItems, searchByPrefecture, normalizePrefecture,
    buildNervEmbed, startNervMonitor,
};
