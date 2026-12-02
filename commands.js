'use strict';

// 元の JyracBOT の index.js から、この Bot のぶんだけ取り出したもの
const { SlashCommandBuilder, ChannelType, InteractionContextType } = require('discord.js');

const commands = [
    new SlashCommandBuilder()
        .setName('earthquake-setup')
        .setDescription('地震・緊急地震速報の通知チャンネルを設定または解除します')
        .addChannelOption(o => o.setName('channel').setDescription('通知先チャンネル（省略すると設定を解除）').setRequired(false)),

    new SlashCommandBuilder()
        .setName('earthquake-test')
        .setDescription('地震通知の表示テストを行います（管理者専用）')
        .addStringOption(o =>
            o.setName('type')
                .setDescription('通知の種類')
                .setRequired(true)
                .addChoices(
                    { name: '🌏 震源・震度情報（確定報）',          value: 'quake' },
                    { name: '🚨 緊急地震速報（EEW）形式',            value: 'eew' },
                    { name: '▶️ 震度速報→震源情報→確定報 の連続テスト', value: 'sequence' },
                    { name: '🌊 津波警報・注意報',                  value: 'tsunami' },
                )
        )
        .addStringOption(o =>
            o.setName('location')
                .setDescription('震源地プリセット')
                .setRequired(false)
                .addChoices(
                    { name: '東京 (東京湾北部)',          value: 'tokyo' },
                    { name: '大阪 (大阪府南部)',          value: 'osaka' },
                    { name: '仙台 (宮城県沖)',            value: 'sendai' },
                    { name: '福岡 (福岡県西方沖)',        value: 'fukuoka' },
                    { name: '北海道 (胆振地方中東部)',    value: 'hokkaido' },
                    { name: '沖縄 (沖縄本島近海)',        value: 'okinawa' },
                )
        ),

    new SlashCommandBuilder()
        .setName('weather-setup')
        .setDescription('特務機関NERVの気象情報を自動通知するチャンネルを設定します')
        .addChannelOption(o => o.setName('channel')
            .setDescription('通知先チャンネル (省略すると設定を解除します)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        ),

    new SlashCommandBuilder()
        .setName('weather-nerv')
        .setDescription('特務機関NERVの最新情報を都道府県名で検索し、最新の1件を表示します')
        .addStringOption(o => o.setName('prefecture').setDescription('都道府県名（例: 東京都、大阪府、福岡県、北海道）').setRequired(true)),
].map(c => c.toJSON());

module.exports = { commands };
