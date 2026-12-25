// Checks provider mode routing, budget guards and the quota snapshot keys the router reads.
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    DEFAULT_PROVIDER_ORDER,
    GoogleAppsScriptProvider,
    ProviderRequestError,
    TranslationRouter,
    normalizeProviderMode,
    normalizeProviderName,
    providerModeChoices,
    providerModeLabel,
    providerModeOrder,
    ruleProviderMode
} = require('../features/translation/providers.js');

function configuredProvider(overrides = {}) {
    return {
        configured: true,
        dailyCallLimit: 0,
        dailyCharLimit: 0,
        monthlyCharLimit: 0,
        ...overrides
    };
}

function fakeSnapshot(overrides = {}) {
    return {
        day_key: '2026-12-14',
        month_key: '2026-12',
        day: { requests: 0, chars: 0, cache_hits: 0, errors: 0, rate_limits: 0 },
        month: { requests: 0, chars: 0, cache_hits: 0, errors: 0, rate_limits: 0 },
        cooldown_until: null,
        last_error: null,
        ...overrides
    };
}

function memoryStore({ cached = null } = {}) {
    const events = [];
    return {
        events,
        getCachedTranslation: async () => cached,
        getUsageSnapshot: async () => fakeSnapshot(),
        isQuotaAlertSent: () => false,
        markQuotaAlertsSent: async () => {},
        recordUsage: async (name, entry) => { events.push({ name, kind: 'usage', ...entry }); },
        recordTranslationSuccess: async (name, entry) => { events.push({ name, kind: 'success', ...entry }); }
    };
}

test('provider names and modes normalize aliases', () => {
    assert.equal(normalizeProviderName('Azure AI Translator'), 'azure');
    assert.equal(normalizeProviderName('Google Apps Script'), 'apps_script');
    assert.equal(normalizeProviderName('google'), 'apps_script');
    assert.equal(normalizeProviderName('unknown'), null);
    assert.equal(normalizeProviderMode('DeepL First'), 'deepl');
    assert.equal(normalizeProviderMode('Auto'), 'auto');
    assert.equal(normalizeProviderMode('default'), 'auto');
    assert.equal(normalizeProviderMode('auto (Azure \u2192 Google)'), 'auto');
    assert.equal(normalizeProviderMode(''), null);
    assert.equal(ruleProviderMode({ provider_mode: 'deepL first' }), 'deepl');
    assert.equal(ruleProviderMode({ providerMode: 'Fast' }), 'fast');
    assert.equal(ruleProviderMode(null), 'auto');
});

test('provider modes expand into their fallback chains', () => {
    assert.deepEqual(providerModeOrder('smart'), ['deepl', 'azure', 'apps_script', 'mymemory']);
    assert.deepEqual(providerModeOrder('cheap'), ['mymemory', 'apps_script', 'azure', 'deepl']);
    assert.deepEqual(providerModeOrder('deepl'), ['deepl', 'azure', 'apps_script', 'mymemory']);
    assert.deepEqual(providerModeOrder('auto', { defaultOrder: ['mymemory', 'azure'] }), ['mymemory', 'azure']);
    assert.equal(providerModeLabel('smart'), 'Smart (DeepL \u2192 Azure \u2192 Google \u2192 MyMemory)');
    assert.equal(providerModeLabel('deepl', { includeChain: false }), 'DeepL First');
});

test('provider mode choices filter by alias or chain text', () => {
    const all = providerModeChoices();
    assert.equal(all.length, 10);
    assert.equal(all[0][1], 'auto');
    assert.equal(all[0][0], `Auto (${['Azure', 'Google', 'MyMemory', 'DeepL'].join(' \u2192 ')})`);

    const secure = providerModeChoices('secure');
    assert.deepEqual(secure.map(([, mode]) => mode), ['secure']);
    const allWithGoogle = providerModeChoices('google');
    assert.equal(allWithGoogle.length, 9);
    assert.equal(allWithGoogle.some(([, mode]) => mode === 'secure'), false);
    assert.equal(providerModeLabel('secure'), 'Secure (Azure)');
    const none = providerModeChoices('no-such-provider');
    assert.deepEqual(none, []);

    const emptyDefault = providerModeChoices('', { defaultOrder: ['mymemory'] });
    assert.equal(emptyDefault[0][0], 'Auto (MyMemory)');
});

test('rule mode order filters out unconfigured providers and falls back to auto', () => {
    const router = new TranslationRouter({}, {
        providers: {
            azure: configuredProvider(),
            mymemory: configuredProvider(),
            deepl: configuredProvider({ configured: false })
        },
        providerOrder: DEFAULT_PROVIDER_ORDER
    });
    assert.deepEqual(router.providerOrder, ['azure', 'mymemory', 'deepl']);
    assert.deepEqual(router.resolveProviderOrder('smart'), ['deepl', 'azure', 'mymemory']);
    assert.deepEqual(router.resolveProviderOrder('cheap'), ['mymemory', 'azure', 'deepl']);
    assert.deepEqual(router.resolveProviderOrder(null), ['azure', 'mymemory', 'deepl']);
    assert.deepEqual(router.resolveProviderOrder('secure'), ['azure']);
});

test('Secure uses only Azure and never falls back, not even when Azure is out or missing', async () => {
    const calls = [];
    const provider = name => configuredProvider({ translate: async text => { calls.push(name); return [`[${name}] ${text}`, 'en']; } });
    const failing = configuredProvider({ translate: async () => { throw new ProviderRequestError('Azure is down'); } });
    const router = new TranslationRouter(memoryStore(), {
        providers: { azure: failing, apps_script: provider('apps_script'), mymemory: provider('mymemory'), deepl: provider('deepl') },
        providerOrder: ['azure', 'apps_script', 'mymemory', 'deepl']
    });
    await assert.rejects(router.translate('account secret', { targetLanguage: 'es', providerMode: 'secure', useCache: false }));
    router.close();
    const withoutAzure = new TranslationRouter(memoryStore(), {
        providers: { apps_script: provider('apps_script'), mymemory: provider('mymemory'), deepl: provider('deepl') },
        providerOrder: ['mymemory', 'apps_script', 'deepl']
    });
    assert.deepEqual(withoutAzure.resolveProviderOrder('secure'), []);
    await assert.rejects(withoutAzure.translate('account secret', { targetLanguage: 'es', providerMode: 'secure' }));
    withoutAzure.close();
    assert.deepEqual(calls, []);
});

test('providerCanRun honors a stored cooldown and quota caps', async () => {
    const snapshots = {
        azure: fakeSnapshot(),
        deepl: fakeSnapshot({ cooldown_until: '2026-12-14T12:15:00.000Z' }),
        mymemory: fakeSnapshot({
            day: { requests: 5, chars: 0, cache_hits: 0, errors: 0, rate_limits: 0 }
        })
    };
    const store = {
        getUsageSnapshot: async (name) => snapshots[name]
    };
    const router = new TranslationRouter(store, {
        providers: {
            azure: configuredProvider({ monthlyCharLimit: 10 }),
            deepl: configuredProvider(),
            mymemory: configuredProvider({ dailyCallLimit: 5 })
        }
    });

    assert.equal(await router.providerCanRun('azure', {
        target: 'es', source: 'en', charLength: 5
    }), true);
    assert.equal(await router.providerCanRun('azure', {
        target: 'es', source: 'en', charLength: 11
    }), false);
    assert.equal(await router.providerCanRun('deepl', {
        target: 'es', source: 'en', charLength: 1
    }), false);
    assert.equal(await router.providerCanRun('mymemory', {
        target: 'es', source: 'en', charLength: 1
    }), false);
    assert.deepEqual(router.withinBudget('azure', 6, fakeSnapshot({
        month: { requests: 1, chars: 5, cache_hits: 0, errors: 0, rate_limits: 0 }
    })), [false, 'Monthly character cap reached']);
});

test('a failing provider falls back to the next configured provider', async () => {
    const store = memoryStore();
    const router = new TranslationRouter(store, {
        providers: {
            azure: configuredProvider({
                translate: async () => { throw new ProviderRequestError('upstream error'); }
            }),
            mymemory: configuredProvider({ translate: async () => ['Hola', 'en'] })
        },
        providerOrder: ['azure', 'mymemory']
    });

    const result = await router.translate('Hello', { targetLanguage: 'es', sourceLanguage: 'en' });
    assert.equal(result.text, 'Hola');
    assert.equal(result.provider, 'mymemory');
    assert.equal(result.cached, false);
    assert.ok(store.events.some(event => event.name === 'azure' && event.kind === 'usage' && event.errors === 1));
    assert.ok(store.events.some(event => event.name === 'mymemory' && event.kind === 'success' && event.chars === 5));
    assert.equal(store.events.find(event => event.kind === 'success').cacheEntry.providerScope, null);
    router.close();
});

test('cached phrases are returned without calling a provider', async () => {
    const store = memoryStore({
        cached: {
            detected_source_lang: 'es',
            translated_text: 'Hello',
            provider: 'azure'
        }
    });
    let called = false;
    const router = new TranslationRouter(store, {
        providers: {
            azure: configuredProvider({ translate: async () => { called = true; return ['Hello', 'es']; } })
        }
    });

    const result = await router.translate('Hola', { targetLanguage: 'en' });
    assert.equal(result.text, 'Hello');
    assert.equal(result.cached, true);
    assert.equal(result.sourceLanguage, 'es');
    assert.equal(called, false);
    assert.ok(store.events.some(event => event.name === 'azure' && event.cacheHits === 1));
});

test('a provider that does not answer is left out for a minute', async t => {
    // Azure accepts connections but never answers, so every message would wait for its time limits.
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 24) });
    const alerts = t.mock.method(console, 'warn', () => { });
    const lines = t.mock.method(console, 'log', () => { });
    const unanswered = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const calls = { detect: 0, translate: 0 };
    let detects = false;
    const router = new TranslationRouter(memoryStore(), { providers: {
        azure: configuredProvider({
            detect: async () => { calls.detect += 1; if (!detects) throw unanswered; return ['en', 0.98]; },
            translate: async () => { calls.translate += 1; throw unanswered; }
        }),
        deepl: configuredProvider({ translate: async text => [`[DL] ${text}`, 'en'] })
    }, providerOrder: ['azure', 'deepl'], detectFirst: true });
    const translate = async text => {
        assert.equal((await router.translate(text, { targetLanguage: 'es' })).provider, 'deepl');
        return [calls.detect, calls.translate];
    };

    assert.deepEqual(await translate('One'), [1, 1]);
    assert.deepEqual(await translate('Two'), [1, 1]);
    t.mock.timers.tick(61_000);
    assert.deepEqual(await translate('Three'), [2, 2]);
    assert.equal(lines.mock.calls.filter(call => String(call.arguments[0]).includes('does not answer')).length, 2);
    assert.equal(alerts.mock.callCount(), 0);

    // A single unanswered request between answers changes nothing.
    t.mock.timers.tick(61_000);
    detects = true;
    assert.deepEqual(await translate('Four'), [3, 3]);
    assert.deepEqual(await translate('Five'), [4, 4]);
    router.close();
});

test('the short limit of Google Apps Script does not count as the daily quota', async () => {
    const failure = async error => {
        const provider = new GoogleAppsScriptProvider({ webappUrl: 'https://script.google.com/macros/s/abc/exec', secretToken: 'sec',
            fetchImpl: async () => Response.json({ ok: false, error }) });
        return provider.translate('Hello', { targetLanguage: 'es' }).then(() => null, reason => [reason.period, reason.retryAfterSeconds]);
    };
    assert.deepEqual(await failure('Service invoked too many times for one day: urlfetch.'), ['day', null]);
    assert.deepEqual(await failure('Service invoked too many times in a short time: urlfetch. Try Utilities.sleep(1000) between calls.'),
        ['transient', 180]);
});

test('the Azure language check skips same-language translations only when enabled', async () => {
    const build = ({ detectFirst, order = ['azure', 'deepl'], cooling = false } = {}) => {
        const store = memoryStore();
        if (cooling) {
            store.getUsageSnapshot = async name => fakeSnapshot(name === 'azure' ? { cooldown_until: '2099-01-01T00:00:00Z' } : {});
        }
        const detectCalls = [];
        const translateCalls = [];
        const azure = configuredProvider({
            translate: async (text, { targetLanguage }) => {
                translateCalls.push([text, targetLanguage]);
                return [`[${targetLanguage}] ${text}`, 'en'];
            },
            detect: async text => {
                detectCalls.push(text);
                if (azure.detectError) throw azure.detectError;
                return ['en', 0.98];
            }
        });
        const deeplCalls = [];
        const deepl = configuredProvider({
            translate: async (text, { targetLanguage }) => {
                deeplCalls.push([text, targetLanguage]);
                return [`[DL:${targetLanguage}] ${text}`, 'en'];
            }
        });
        const router = new TranslationRouter(store, { providers: { azure, deepl }, providerOrder: order, detectFirst });
        return { store, router, azure, detectCalls, translateCalls, deeplCalls };
    };

    let fixture = build({ detectFirst: false });
    await fixture.router.translate('Hello there', { targetLanguage: 'en' });
    assert.deepEqual([fixture.detectCalls, fixture.translateCalls.length], [[], 1]);
    fixture.router.close();

    fixture = build({ detectFirst: true });
    const same = await fixture.router.translate('Hello there', { targetLanguage: 'en' });
    assert.deepEqual([same.text, same.sourceLanguage, same.provider, same.detectionScore], ['Hello there', 'en', 'azure', 0.98]);
    assert.deepEqual([fixture.detectCalls, fixture.translateCalls], [['Hello there'], []]);
    assert.equal(fixture.store.events.some(event => event.kind === 'success'), false);
    const other = await fixture.router.translate('Hello there', { targetLanguage: 'es' });
    assert.equal(other.text, '[es] Hello there');
    assert.deepEqual([fixture.detectCalls.length, fixture.translateCalls.length], [1, 1]);
    await fixture.router.translate('Hola amigo', { targetLanguage: 'en', sourceLanguage: 'es' });
    assert.deepEqual([fixture.detectCalls.length, fixture.translateCalls.length], [1, 2]);
    fixture.azure.detectError = new ProviderRequestError('Azure detection HTTP 500.');
    await fixture.router.translate('Something new', { targetLanguage: 'en' });
    assert.deepEqual([fixture.detectCalls.length, fixture.translateCalls.length], [2, 3]);
    fixture.router.close();

    // Other providers are protected too, and get Azure's confidence score for the same language.
    fixture = build({ detectFirst: true, order: ['deepl', 'azure'] });
    const skipped = await fixture.router.translate('Hello there', { targetLanguage: 'en' });
    assert.deepEqual([skipped.provider, fixture.detectCalls, fixture.deeplCalls.length], ['azure', ['Hello there'], 0]);
    const translated = await fixture.router.translate('Hello there', { targetLanguage: 'es' });
    assert.deepEqual([translated.provider, translated.detectionScore, fixture.deeplCalls.length, fixture.translateCalls.length],
        ['deepl', 0.98, 1, 0]);
    fixture.router.close();

    fixture = build({ detectFirst: true, order: ['deepl'] });
    await fixture.router.translate('Hello there', { targetLanguage: 'en' });
    assert.deepEqual([fixture.detectCalls, fixture.deeplCalls.length], [[], 1]);
    fixture.router.close();

    fixture = build({ detectFirst: true, cooling: true });
    await fixture.router.translate('Hello there', { targetLanguage: 'en' });
    assert.deepEqual([fixture.detectCalls, fixture.deeplCalls.length], [[], 1]);
    fixture.router.close();
});

test('with the free language check, Apps Script and MyMemory translate from the language Azure detected', async () => {
    for (const name of ['apps_script', 'mymemory']) {
        const calls = [];
        const other = configuredProvider({
            translate: async (text, { targetLanguage, sourceLanguage = null }) => {
                calls.push([text, targetLanguage, sourceLanguage]);
                return [`[${sourceLanguage}>${targetLanguage}] ${text}`, sourceLanguage];
            }
        });
        const azure = configuredProvider({ translate: async text => [`[az] ${text}`, 'pt'], detect: async () => ['pt', 0.98] });
        const router = new TranslationRouter(memoryStore(),
            { providers: { azure, [name]: other }, providerOrder: [name, 'azure'], detectFirst: true });
        const result = await router.translate('Bom dia pessoal', { targetLanguage: 'en' });
        assert.deepEqual([result.provider, result.text, result.sourceLanguage, result.detectionScore],
            [name, '[pt>en] Bom dia pessoal', 'pt', 0.98], name);
        router.close();
        const plain = new TranslationRouter(memoryStore(), { providers: { azure, [name]: other }, providerOrder: [name, 'azure'] });
        await plain.translate('Bom dia pessoal', { targetLanguage: 'es' });
        assert.deepEqual(calls, [['Bom dia pessoal', 'en', 'pt'], ['Bom dia pessoal', 'es', null]], name);
        plain.close();
    }
});

test('translations keep the message line breaks with every provider', async () => {
    const google = configuredProvider({ translate: async text => [text.toUpperCase().replaceAll('\n', '\n\n'), 'es'] });
    const router = new TranslationRouter(memoryStore(), { providers: { apps_script: google }, providerOrder: ['apps_script'] });
    const single = await router.translate('hola\nque tal', { targetLanguage: 'en' });
    const blank = await router.translate('hola\n\nque tal', { targetLanguage: 'en' });
    assert.deepEqual([single.text, blank.text], ['HOLA\nQUE TAL', 'HOLA\n\n\n\nQUE TAL']);
    router.close();
});

test('DeepL sends context and formality only when set, and the router passes context only to DeepL', async () => {
    const { DeepLTranslatorProvider } = require('../features/translation/providers.js');
    const sent = [];
    const fetchImpl = async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ translations: [{ text: 'Hallo', detected_source_language: 'EN' }] }), { status: 200 });
    };
    await new DeepLTranslatorProvider({ apiKey: 'k:fx', fetchImpl }).translate('Hello', { targetLanguage: 'de' });
    assert.deepEqual(['context' in sent.at(-1), 'formality' in sent.at(-1)], [false, false]);
    const tuned = new DeepLTranslatorProvider({ apiKey: 'k:fx', fetchImpl, formality: 'LESS' });
    await tuned.translate('Hello', { targetLanguage: 'de', context: 'Can you come?' });
    assert.deepEqual([sent.at(-1).context, sent.at(-1).formality], ['Can you come?', 'prefer_less']);
    assert.equal(new DeepLTranslatorProvider({ apiKey: 'k', formality: 'more' }).formality, 'prefer_more');
    assert.equal(new DeepLTranslatorProvider({ apiKey: 'k', formality: 'casual' }).formality, '');

    const azureOptions = [];
    const deeplContexts = [];
    const router = new TranslationRouter(memoryStore(), {
        providers: {
            azure: configuredProvider({
                translate: async (text, options) => { azureOptions.push(options); return [`[az] ${text}`, 'en']; }
            }),
            deepl: configuredProvider({
                translate: async (text, options) => { deeplContexts.push(options.context ?? null); return [`[dl] ${text}`, 'en']; }
            })
        },
        providerOrder: ['azure', 'deepl']
    });
    const first = await router.translate('Hello', { targetLanguage: 'es', context: 'Earlier line' });
    assert.deepEqual([first.provider, 'context' in azureOptions[0]], ['azure', false]);
    const second = await router.translate('Hello again', { targetLanguage: 'es', providerMode: 'deepl', context: 'Earlier line' });
    assert.deepEqual([second.provider, deeplContexts], ['deepl', ['Earlier line']]);
    router.close();
});

test('the router masks every provider with the same lists and Azure also tags swear words when asked', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { AzureTranslatorProvider } = require('../features/translation/providers.js');
    const { TranslationStore } = require('../features/translation/store.js');
    const requests = [];
    const fetchImpl = async url => {
        const profanityAction = new URL(url).searchParams.get('profanityAction');
        requests.push(profanityAction);
        // Azure catches "idiota" with its own detection; the shared lists do not include it.
        const text = profanityAction === 'Marked'
            ? 'This is <profanity>shit</profanity>, <profanity>idiot</profanity>'
            : 'This is shit, idiot';
        return new Response(JSON.stringify([{ translations: [{ text, to: 'en' }],
            detectedLanguage: { language: 'es', score: 1 } }]), { status: 200 });
    };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-translation-profanity-'));
    const store = new TranslationStore({ db: null, filePath: path.join(directory, 't.json'), storageMode: 'json',
        logger: { log() {}, warn() {} } });
    const mymemoryCalls = [];
    const router = new TranslationRouter(store, {
        providers: {
            azure: new AzureTranslatorProvider({ apiKey: 'k', region: 'westeurope', fetchImpl }),
            mymemory: configuredProvider({
                translate: async (text, { targetLanguage }) => {
                    mymemoryCalls.push(text);
                    return [`[${targetLanguage}] eres un pendejo, what the fuck`, 'en'];
                }
            })
        },
        providerOrder: ['azure', 'mymemory']
    });
    try {
        const plain = await router.translate('Esto es una mierda, idiota', { targetLanguage: 'en' });
        const masked = await router.translate('Esto es una mierda, idiota', { targetLanguage: 'en', profanityFilter: true });
        assert.deepEqual([plain.text, masked.text], ['This is shit, idiot', 'This is s\\*\\*t, i\\*\\*\\*t']);
        // A plain Azure translation has no tags, so the filtered rule asks Azure again, with tags.
        assert.deepEqual(requests, [null, 'Marked']);
        const againPlain = await router.translate('Esto es una mierda, idiota', { targetLanguage: 'en' });
        const againMasked = await router.translate('Esto es una mierda, idiota', { targetLanguage: 'en', profanityFilter: true });
        assert.deepEqual([againPlain.cached, againMasked.cached, againPlain.text, againMasked.text],
            [true, true, 'This is shit, idiot', 'This is s\\*\\*t, i\\*\\*\\*t']);
        assert.equal(requests.length, 2);

        // Providers without tagging get the same shared lists, and a filtered rule reuses their cache.
        const cheapPlain = await router.translate('You are an idiot', { targetLanguage: 'es', providerMode: 'cheap' });
        const cheapMasked = await router.translate('You are an idiot',
            { targetLanguage: 'es', providerMode: 'cheap', profanityFilter: true });
        assert.equal(cheapPlain.text, '[es] eres un pendejo, what the fuck');
        assert.deepEqual([cheapMasked.text, cheapMasked.cached, mymemoryCalls.length],
            ['[es] eres un p\\*\\*\\*\\*\\*o, what the f\\*\\*k', true, 1]);
    } finally {
        router.close();
        store.stopSyncLoop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
