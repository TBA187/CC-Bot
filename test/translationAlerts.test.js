// Checks translation incident delivery: delays, owner pings, recovery replies, retries and one-off quota alerts.
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { TranslationAlerts } = require('../features/translation/TranslationAlerts.js');

function fixture({ channelId = '900', ownerId = '42', guildId = '100', failSends = 0 } = {}) {
    const sent = [];
    let failures = failSends;
    const channel = {
        guildId: '100',
        isTextBased: () => true,
        send: async payload => {
            if (failures > 0) {
                failures -= 1;
                throw new Error('Discord is unavailable.');
            }
            sent.push(payload);
            return { id: `log-${sent.length}` };
        }
    };
    const client = { channels: { cache: new Map(), fetch: async () => channel } };
    const alerts = new TranslationAlerts({ client, channelId, ownerId, guildId, retryMs: 10 });
    alerts.start();
    return { alerts, sent };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a warning pings the owner once and its recovery replies without a ping', async () => {
    const { alerts, sent } = fixture();
    alerts.report({ key: 'translation-providers', title: 'Translation providers', description: 'All providers are down.' });
    alerts.report({ key: 'translation-providers', title: 'Translation providers', description: 'Still down.' });
    await wait(20);
    assert.equal(sent.length, 1);
    const warning = sent[0].embeds[0].data;
    assert.equal(warning.title, 'Warning: Translation providers');
    assert.equal(warning.description, 'All providers are down.');
    assert.equal(warning.footer.text, 'Crow Control • Translation providers');
    assert.deepEqual(warning.fields.map(field => field.name), ['First detected', 'Details']);
    assert.equal(sent[0].content, '<@42>');
    assert.deepEqual(sent[0].allowedMentions, { parse: [], users: ['42'] });

    alerts.report({ key: 'translation-providers', recovered: true });
    await wait(20);
    assert.equal(sent.length, 2);
    const recovery = sent[1].embeds[0].data;
    assert.equal(recovery.title, 'Recovered: Translation providers');
    assert.equal(recovery.description, 'The affected service has reported recovery.');
    assert.equal(recovery.color, 0x57F287);
    assert.deepEqual(recovery.fields.map(field => field.name), ['First detected', 'Duration']);
    assert.equal(sent[1].content, undefined);
    assert.deepEqual(sent[1].reply, { messageReference: 'log-1', failIfNotExists: false });

    alerts.report({ key: 'translation-providers', title: 'Translation providers', description: 'Down again.' });
    await wait(20);
    assert.equal(sent.length, 3);
    alerts.stop();
});

test('a recovery before the delay sends nothing', async () => {
    const { alerts, sent } = fixture();
    alerts.report({ key: 'translation-providers', title: 'Translation providers',
        description: 'All providers are down.', delay: 40 });
    alerts.report({ key: 'translation-providers', recovered: true });
    await wait(80);
    assert.equal(sent.length, 0);
    alerts.stop();
});

test('a delayed incident is delivered once the delay passes', async () => {
    const { alerts, sent } = fixture();
    alerts.report({ key: 'translation-providers', title: 'Translation providers',
        description: 'All providers are down.', delay: 30 });
    await wait(5);
    assert.equal(sent.length, 0);
    await wait(60);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].embeds[0].data.description, 'All providers are down.');
    alerts.stop();
});

test('quota alerts use their own title and fields and can repeat for a new key', async () => {
    const { alerts, sent } = fixture();
    const quota = threshold => ({
        key: `translation-quota:azure:month:2026-12:monthly_chars:${threshold}`,
        title: 'Translation API Usage',
        description: `Azure AI Translator has used ${threshold}.0% of its monthly character allowance.`,
        alertTitle: `Warning: Azure AI Translator Quota at ${threshold}%`,
        recoverable: false,
        fields: [['Quota Usage', '1,755,000 / 1,950,000 chars (90.0%)'], ['Provider Chain', '1. Azure AI Translator']]
    });
    alerts.report(quota(90));
    await wait(20);
    alerts.report(quota(90));
    alerts.report(quota(100));
    await wait(20);
    assert.equal(sent.length, 3);
    assert.equal(sent[0].embeds[0].data.title, 'Warning: Azure AI Translator Quota at 90%');
    assert.deepEqual(sent[0].embeds[0].data.fields.map(field => field.name), ['Quota Usage', 'Provider Chain']);
    assert.equal(sent[0].content, '<@42>');
    assert.equal(sent[2].embeds[0].data.title, 'Warning: Azure AI Translator Quota at 100%');
    alerts.stop();
});

test('a failed delivery is retried', async () => {
    const { alerts, sent } = fixture({ failSends: 1 });
    alerts.report({ key: 'translation-auth:azure', title: 'Azure AI Translator authentication',
        description: 'Authentication failed.' });
    await wait(60);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].embeds[0].data.title, 'Warning: Azure AI Translator authentication');
    alerts.stop();
});

test('stopping cancels pending alerts and ignores later reports', async () => {
    const { alerts, sent } = fixture();
    alerts.report({ key: 'delayed', title: 'Delayed', description: 'Later.', delay: 20 });
    alerts.stop();
    alerts.report({ key: 'after-stop', title: 'After stop', description: 'Ignored.' });
    await wait(50);
    assert.equal(sent.length, 0);
});

test('an incident without a configured channel is dropped without failing', async () => {
    const { alerts, sent } = fixture({ channelId: '' });
    alerts.report({ key: 'translation-providers', title: 'Translation providers', description: 'Outage.' });
    await wait(20);
    assert.equal(sent.length, 0);
    alerts.stop();
});

test('an alert channel in another server is never used', async () => {
    const { alerts, sent } = fixture({ guildId: '999' });
    alerts.report({ key: 'translation-providers', title: 'Translation providers', description: 'Outage.' });
    await wait(20);
    assert.equal(sent.length, 0);
    alerts.stop();
});
