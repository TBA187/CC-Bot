// Message filtering, Discord token masking, and reply formatting helpers.
'use strict';

const { chatterCoverage } = require('./chatter.js');
const { CASE_INSENSITIVE_TERMS, CONTEXTUAL_TERMS } = require('./glossary.js');
const { _LATIN_STOPWORDS } = require('./languages.js');

const _FENCED_CODE_RE = /```[\s\S]*?```/g;
const _INLINE_CODE_RE = /`[^`\n]+`/g;
const _SPOILER_RE = /\|\|(?:[^|]|\|(?!\|))+\|\|/g;
const _SHOWDOWN_BODY_PATTERN = String.raw`(?:[A-Z][A-Za-z0-9-]*(?:\s+\([A-Za-z0-9 -]+\))?(?:\s*@\s*[^\r\n]+)?[ \t]*\r?\n)?`
    + String.raw`(?:(?:Ability|EVs|IVs|Level|Shiny|Happiness|Tera Type)\s*:[^\r\n]*|[A-Za-z]+\s+Nature[^\r\n]*)`
    + String.raw`(?:\r?\n(?:(?:Ability|EVs|IVs|Level|Shiny|Happiness|Tera Type)\s*:[^\r\n]*|[A-Za-z]+\s+Nature[^\r\n]*))*`
    + String.raw`(?:\r?\n[ \t]*-[ \t]*[^\r\n]+){1,4}`;
const _SHOWDOWN_SET_RE = new RegExp('^' + _SHOWDOWN_BODY_PATTERN, 'gmu');
const _SLASH_COMMAND_PILL_RE = /<\/[A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+){0,2}:\p{Nd}+>/gu;
const _TIMESTAMP_RE = /<t:-?\p{Nd}+(?::[tTdDfFR])?>/gu;
const _MENTION_RE = /<(?:@!?\p{Nd}+|@&\p{Nd}+|#\p{Nd}+)>/gu;
const _CUSTOM_EMOJI_RE = /<a?:[A-Za-z0-9_]+:\p{Nd}+>/gu;
const _URL_RE = /https?:\/\/[^\s<>]+/gi;
const _SPOILER_OR_URL_RE = new RegExp(
    '(?<spoiler>' + _SPOILER_RE.source + ')|(?<url>' + _URL_RE.source + ')',
    'giu'
);
// Unicode-aware word boundary: a letter, digit or underscore on exactly one side.
const _WORD_BOUNDARY = String.raw`(?:(?<![\p{L}\p{N}_])(?=[\p{L}\p{N}_])|(?<=[\p{L}\p{N}_])(?![\p{L}\p{N}_]))`;
const _EMAIL_RE = new RegExp(
    _WORD_BOUNDARY + '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}' + _WORD_BOUNDARY,
    'gu'
);
const _PROTECT_PATTERNS = [
    _FENCED_CODE_RE,
    _INLINE_CODE_RE,
    _SPOILER_RE,
    _SHOWDOWN_SET_RE,
    _SLASH_COMMAND_PILL_RE,
    _TIMESTAMP_RE,
    _MENTION_RE,
    _CUSTOM_EMOJI_RE,
    _URL_RE,
    _EMAIL_RE
];
const _PLACEHOLDER_TOKEN_RE = new RegExp(
    '(?:'
    + String.raw`[\[［【]\s*[\[［【]\s*cc\s*[_-]?\s*(\p{Nd}+)\s*[\]］】]\s*[\]］】]`
    + String.raw`|[\[［【]\s*cc\s*[_-]?\s*(\p{Nd}+)\s*[\]］】]`
    + ')',
    'giu'
);
const _ANY_PLACEHOLDER_RE = /\[\[CC\p{Nd}+\]\]/gu;
const _INTACT_PLACEHOLDER_RE = /^\[\[CC\p{Nd}+\]\]$/u;
// Every shape a translator may leave of a placeholder, including a lost number or bracket and Cyrillic letters.
const _PLACEHOLDER_LIKE_RE = new RegExp([
    String.raw`[\[［【](?:\s*[\[［【])?\s*(?:cc|сс|цц)\s*[_-]?\s*(\p{Nd}+)(?:\s*[\]］】]){0,2}`,
    String.raw`[\[［【]\s*[\[［【]\s*(?:cc|сс|цц)(?![\p{L}\p{N}_])(?:\s*[\]］】]){0,2}`,
    String.raw`[\[［【]\s*(?:cc|сс|цц)(?:\s*[\]］】]){1,2}`,
    String.raw`(?<![A-Za-z0-9])cc(\p{Nd}+)(?![A-Za-z0-9])(?:\s*[\]］】]){0,2}`
].join('|'), 'giu');
const _PRO_AMOUNT_RE = new RegExp(
    _WORD_BOUNDARY + String.raw`\p{Nd}+(?:[.,]\p{Nd}+)?[kmb]` + _WORD_BOUNDARY,
    'giu'
);
const _WORD_EDGE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const _WHITESPACE_RE = /\s+/g;
const _LAUGHTER_TOKEN_RE = /^(?:(?:ha|he|hi|ho|ja|je|ka|rs){2,}[hahejikars]*|k{3,}|l+o+l+|l+m+f*a+o+|r+o+f+l+|x+d+|w{3,})$/i;
const _LEADING_EDGE_TOKEN_RE = /^(?:<a?:[A-Za-z0-9_]+:\p{Nd}+>[ \t\r\n]*|```[\s\S]*?```[ \t\r\n]*|<t:-?\p{Nd}+(?::[tTdDfFR])?>[,:;!\t \r\n-]+|<(?:\/[A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+){0,2}:\p{Nd}+)>[,:;!\t \r\n-]+|<(?:@!?\p{Nd}+|@&\p{Nd}+|#\p{Nd}+)>(?:[,:;!-]+[ \t\r\n]*|[ \t]*\r?\n[ \t\r\n]*|[ \t]+(?=[^a-z\s])))+/u;
const _TRAILING_EDGE_TOKEN_RE = new RegExp(
    '(?:'
    + String.raw`[ \t\r\n]*<a?:[A-Za-z0-9_]+:\p{Nd}+>`
    + String.raw`|[ \t\r\n]*` + '```[\\s\\S]*?```'
    + String.raw`|\r?\n` + _SHOWDOWN_BODY_PATTERN
    + String.raw`|(?:\r?\n[ \t]*|(?<=[.!?])[ \t]+)https?://[^\s<>]+`
    + ')+$',
    'mu'
);

// Common game, trade, and Discord shorthand that wastes translation quota and rarely needs translating.
const IGNORED_SHORT_TOKENS = new Set([
    'ok', 'okay', 'oki', 'okie', 'k', 'kk', 'mk', 'ty', 'thx', 'thnx', 'tyvm', 'np', 'yw',
    'gg', 'ggwp', 'wp', 'gl', 'hf', 'glhf', 'gj', 'ez', 'nt', 'brb', 'afk', 'omw', 'gtg',
    'g2g', 'ttyl', 'cya', 'rn', 'asap', 'pc', 'dc', 'cc', 'ign', 'iv', 'ivs', 'ev', 'evs',
    'lvl', 'hp', 'atk', 'def', 'spa', 'spd', 'spe', 'sry', 'mb', 'btw', 'idk', 'ikr',
    'imo', 'tbh', 'ngl', 'smh', 'nvm', 'rip', 'oof', 'bruh', 'bro', 'sis', 'lol', 'lmao',
    'lmfao', 'rofl', 'xd', 'omg', 'wtf', 'pls', 'plz', 'yo', 'hey', 'hi', 'bye', 'gn',
    'gm', 'wb', 'lf', 'wtb', 'wts', 'wtt', 'obo', 'c/o', 'b/o', 'a/w', 'tba', 'tbd',
    'dm', 'pm', 'ping', 'hm', 'hmm', 'uh', 'um', 'ah', 'oh', 'eh', 'mm', 'mhm',
    'wow', 'nah', 'meh', 'yay', 'yup', 'welp', 'fuck', 'fck', 'shit', 'damn'
]);

// Two-letter standalone words and replies that should still be translated as single messages.
const _MEANINGFUL_TWO_LETTER_WORDS = new Set([
    'du', 'ja', 'nu', 'vi', 'er', 'på', 'os', 'så', 'må', 'få', 'gå', 'se', 'ny',
    'sí', 'si', 'no', 'ir', 'va', 'tu', 'tú', 'te', 'mi', 'su', 'ya',
    'où', 'ça', 'ce', 'je', 'il', 'on', 'un',
    'es', 'zu', 'ab', 'an', 'ob',
    'da', 'ne', 'да', 'не', 'ты', 'вы', 'мы', 'он', 'ну', 'же', 'ли',
    'לא', 'כן', 'ما', 'لا', 'من', 'في', 'هل',
    'po', 'jo', 'ku', 'të', 'më', 'në'
]);

const _CREDENTIAL_2FA_BOUNDED_LABELS = String.raw`2fa(?:\s+code)?|otp(?:\s+code)?|totp|`
    + String.raw`(?:auth(?:entication)?|verification|security|backup|recovery|login|access|sign[-\s]?in|confirmation)\s+code|`
    + String.raw`one[-\s]?time\s+(?:code|password|pin)|`
    + String.raw`verifiseringskode|bekreftelseskode|sikkerhetskode|engangskode|`
    + String.raw`verifikationskode|sikkerhedskode|verifieringskod|s(?:ä|a)kerhetskod|eng(?:å|a)ngskod|`
    + String.raw`c[óo]digo\s+(?:de\s+)?(?:verifica(?:ci[óo]n|ção)|seguridad|acesso)|`
    + String.raw`code\s+de\s+(?:v[ée]rification|s[ée]curit[ée])|`
    + String.raw`best(?:ä|a)tigungscode|sicherheitscode|`
    + String.raw`bevestigingscode|veiligheids?code|`
    + String.raw`do[ğg]rulama\s+kodu|g[üu]venlik\s+kodu|`
    + String.raw`cod\s+de\s+(?:verificare|securitate)|`
    + String.raw`код\s+(?:подтверждения|безопасности)|`
    + String.raw`(?:ال)?(?:رمز|كود)\s+(?:التحقق|التأكيد|الأمان)|`
    + String.raw`(?:[הבלמוכש])?קוד\s+(?:אימות|אבטחה)|`
    + String.raw`सत्यापन\s*कोड|सुरक्षा\s*कोड|`
    + String.raw`mã\s+(?:xác\s+minh|bảo\s+mật)|`
    + String.raw`kode\s+(?:verifikasi|keamanan)`;
const _CREDENTIAL_2FA_SCRIPT_LABELS = String.raw`認証コード|確認コード|ワンタイムパスワード|`
    + String.raw`인증\s*(?:코드|번호)|`
    + String.raw`验证码|驗證碼|动态密码|動態密碼|一次性密码|`
    + String.raw`รหัส\s*(?:ยืนยัน|ความปลอดภัย)`;
const _CREDENTIAL_PIN_BOUNDED_LABELS = String.raw`passcode|`
    + String.raw`pin[-\s]+(?:code|kode|kod|koodi|kood|kods|kodas)|pincode|`
    + String.raw`c[óo]digo\s+pin|code\s+pin|`
    + String.raw`пін[-\s]?код|пин[-\s]?код|`
    + String.raw`पिन\s+कोड|পিন\s+কোড|`
    + String.raw`mã\s*pin`;
const _CREDENTIAL_PIN_SCRIPT_LABELS = String.raw`暗証番号|ピンコード|รหัส\s*pin`;
const _CREDENTIAL_PASSWORD_BOUNDED_LABELS = String.raw`pass(?:word|wd|phrase)s?|pwd|pw|`
    + String.raw`contrase(?:ñ|n)as?|claves?|senhas?|palavra[-\s]?passes?|`
    + String.raw`mots?\s+de\s+passe|mdp|passworts?|kennworts?|wachtwoord(?:en|je|s)?|`
    + String.raw`kodeord(?:et|ene)?|adgangskode(?:n|t|r|rne)?|l(?:ö|o)senord(?:et|en)?|passord(?:et|ene)?|`
    + String.raw`salasana(?:ni|si|nsa|an|a|lla|lle|sta|ksi)?|lykilor(?:ð|d)(?:ið|s|inu|i)?|`
    + String.raw`parool(?:i|it|ile|iga|ist)?|parole|slaptažod(?:is|į|žio|žiui|žiu|yje)|`
    + String.raw`has(?:ł|l)(?:o|a|u|em|e)|hesl(?:o|a|u|em|e|i)|`
    + String.raw`jelsz(?:ó|o|avam|ava|am|om|ot|ót|avak|ak|uk|atok|otok)?|`
    + String.raw`parol(?:a|ă|i|s|im|ul|ului|ei|ele|elor)?|`
    + String.raw`lozink(?:a|u|e|i|om|ama)|[šs]ifr(?:a|u|e|i|om|ama)|gesl(?:o|a|u|om|ih|e)|`
    + String.raw`парол(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)|парола|лозинка|`
    + String.raw`fjal(?:ë|e)kalim(?:i|in|it|imit|eve)?|`
    + String.raw`κωδικ(?:ός|ού|ό|οί|ών|ούς)(?:\s+πρόσβασης)?|`
    + String.raw`[şs]ifr(?:e|ə)(?:m|n|si|miz|niz|leri|ler)?|`
    + String.raw`(?:ال)?كلمة\s*(?:ال)?(?:مرور|سر)|(?:[הבלמוכש])?סיסמ(?:ה|א|ת|אות)|`
    + String.raw`(?:ال)?رمز\s*(?:عبور|المرور|السر)|`
    + String.raw`पासवर्ड|कूटशब्द|गुप्त\s*शब्द|`
    + String.raw`পাসওয়ার্ড|গুপ্তশব্দ|`
    + String.raw`ਪਾਸਵਰਡ|પાસવર્ડ|`
    + String.raw`கடவுச்சொல்|పాస్వర్డ్|ಪಾಸ್ವರ್ಡ್|പാസ്വേഡ്|`
    + String.raw`پاس\s*ورڈ|`
    + String.raw`m(?:ậ|a)t\s*kh(?:ẩ|a)u|`
    + String.raw`kata\s+(?:sandi|laluan)|nenosiri|wagwoord|`
    + String.raw`პაროლი(?:ა|ს)?|გადასვლის\s*სიტყვა|գաղտնաբառ(?:ը|ն|ս|դ)?|`
    + String.raw`нууц\s*үг|құпия\s*сөз(?:ім|ің|і)?|`
    + String.raw`මුරපදය|`
    + String.raw`erayga\s+sirta\s+ah|`
    + String.raw`የይለፍ\s*ቃል|ọrọ\s*igbaniwọle|\u1ecd\u0300r\u1ecd\u0301\s*igbaniw\u1ecd\u0300le|kalmar\s*sirri|igama(?:\s+lami)?\s+lokungena`;
const _CREDENTIAL_PASSWORD_SCRIPT_LABELS = String.raw`密码|密碼|口令|パスワード|合言葉|비밀번호|암호|รหัสผ่าน|စကားဝှက်|ពាក្យសម្ងាត់|ລະຫັດຜ່ານ`;
const _CREDENTIAL_CODE_BOUNDED_LABELS = String.raw`code|codes|kode|koden|koder|kod|koda|kodu|kodi|kood|koodi|kodas|kods|kód|k[óo]ði|cod|`
    + String.raw`c[óo]digo|c[óo]dice|`
    + String.raw`код|коди|`
    + String.raw`κωδικ(?:ό|ο)ς|`
    + String.raw`(?:ال)?(?:رمز|كود)(?:ي|ك|ه|نا|كم)?|(?:[הבלמוכש])?קוד|کد|`
    + String.raw`कोड|কোড|குறியீடு|కోడ్|ਕੋਡ|કોડ|ಕೋಡ್|കോഡ്|کوڈ|`
    + String.raw`කේතය|`
    + String.raw`კოდი|կոդ|ኮድ|msimbo|koodh|mã`;
const _CREDENTIAL_CODE_SCRIPT_LABELS = String.raw`代码|代碼|コード|코드|รหัส|ລະຫັດ|កូដ|ကုဒ်`;
const _CREDENTIAL_API_LABELS = String.raw`api[ \t_-]?key|api[ \t_-]?token|access[ \t_-]?token|auth(?:entication)?[ \t_-]?token|`
    + String.raw`bearer[ \t_-]?token|client[ \t_-]?secret|secret[ \t_-]?key|private[ \t_-]?key|webhook[ \t_-]?secret|`
    + String.raw`cl[ée][ \t_-]?api|api[ \t_-]?schl[üu]ssel|clave[ \t]+de[ \t]+api|`
    + String.raw`cl[ée][ \t]+d'api|chiave[ \t]+api|klucz[ \t]+api|`
    + String.raw`chave[ \t]+de[ \t]+api|anahtar[ \t]+kelimesi`;
// Combining marks are not word characters, so label boundaries check both letters/digits and marks.
const _UNICODE_COMBINING_MARKS = String.raw`\u0300-\u036f\u0483-\u0489\u0591-\u05c7\u0610-\u061a\u064b-\u065f`
    + String.raw`\u0670\u06d6-\u06ed\u0711\u0730-\u074a\u0900-\u0903\u093a-\u094f`
    + String.raw`\u0951-\u0957\u0962\u0963\u0981-\u0983\u09bc-\u09cd\u09d7\u09e2\u09e3`
    + String.raw`\u0a01-\u0a03\u0a3c-\u0a4d\u0a51\u0a70\u0a71\u0a75\u0a81-\u0a83`
    + String.raw`\u0abc-\u0acd\u0ae2\u0ae3\u0b01-\u0b03\u0b3c-\u0b57\u0b62\u0b63`
    + String.raw`\u0b82\u0bbe-\u0bcd\u0bd7\u0c00-\u0c04\u0c3e-\u0c56\u0c62\u0c63`
    + String.raw`\u0c81-\u0c83\u0cbc-\u0cd6\u0ce2\u0ce3\u0d00-\u0d03\u0d3b-\u0d57`
    + String.raw`\u0d62\u0d63\u0d81-\u0d83\u0dca-\u0ddf\u0df2\u0df3\u0e31-\u0e3a`
    + String.raw`\u0e47-\u0e4e\u0eb1-\u0ebc\u0ec8-\u0ecd\u102b-\u103e\u1056-\u1059`
    + String.raw`\u105e-\u1060\u1062-\u1064\u1067-\u106d\u1071-\u1074\u1082-\u108d`
    + String.raw`\u108f\u109a-\u109d\u17b4-\u17d3\u17dd`;
const _CREDENTIAL_LABEL_START = String.raw`(?<![\p{L}\p{N}])(?<![` + _UNICODE_COMBINING_MARKS + '])';
const _CREDENTIAL_LABEL_END = String.raw`(?![\p{L}\p{N}])(?![` + _UNICODE_COMBINING_MARKS + '])';
const _CREDENTIAL_ANCHOR_RE = new RegExp(
    '(?:'
    + _CREDENTIAL_LABEL_START + '(?<l2fa>' + _CREDENTIAL_2FA_BOUNDED_LABELS + ')' + _CREDENTIAL_LABEL_END
    + '|(?<l2fas>' + _CREDENTIAL_2FA_SCRIPT_LABELS + ')'
    + '|' + _CREDENTIAL_LABEL_START + '(?<lpin>' + _CREDENTIAL_PIN_BOUNDED_LABELS + ')' + _CREDENTIAL_LABEL_END
    + '|(?<lpins>' + _CREDENTIAL_PIN_SCRIPT_LABELS + ')'
    + '|' + _CREDENTIAL_LABEL_START + '(?<lpw>' + _CREDENTIAL_PASSWORD_BOUNDED_LABELS + ')' + _CREDENTIAL_LABEL_END
    + '|(?<lpws>' + _CREDENTIAL_PASSWORD_SCRIPT_LABELS + ')'
    + '|' + _CREDENTIAL_LABEL_START + '(?<lapi>' + _CREDENTIAL_API_LABELS + ')' + _CREDENTIAL_LABEL_END
    + '|' + _CREDENTIAL_LABEL_START + '(?<lwpin>pin)' + _CREDENTIAL_LABEL_END
    + '|' + _CREDENTIAL_LABEL_START + '(?<lpass>pass)' + _CREDENTIAL_LABEL_END
    + '|' + _CREDENTIAL_LABEL_START + '(?<lcode>' + _CREDENTIAL_CODE_BOUNDED_LABELS + ')' + _CREDENTIAL_LABEL_END
    + '|(?<lcodes>' + _CREDENTIAL_CODE_SCRIPT_LABELS + ')'
    + ')',
    'giu'
);
const _ZERO_WIDTH_RE = /[\u200b-\u200f\u2060\ufeff]/;
const _CREDENTIAL_SEPARATOR_PREFIX_RE = /[*_~]{0,4}[ \t]*(?::|：|=|->|=>|—|–)[*_~]{0,4}[ \t]*(?<val>[^\r\n\x00]+)/u;
const _CREDENTIAL_EMPTY_TAIL_RE = /[*_~]{0,4}[ \t]*(?<sep>:|：|=|->|=>|—|–)?[*_~]{0,4}[ \t]*/u;
const _CREDENTIAL_EMPTY_TAIL_FULL_RE = new RegExp('^(?:' + _CREDENTIAL_EMPTY_TAIL_RE.source + ')$', 'u');
const _CREDENTIAL_BARE_LINE_PREFIX_RE = /^[ \t]*(?:[-*+•>][ \t]*){0,4}[*_~]{0,4}$/u;
const _CREDENTIAL_STANDALONE_TAIL_RE = /[*_~]{0,4}[ \t]+(?<val>[^\s\x00]+)[ \t]*/u;
const _CREDENTIAL_PIPE_FIELD_SPLIT_RE = /[ \t]+\|[ \t]+/;
const _NON_SECRET_PASS_MODIFIER_RE = new RegExp(
    _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`battle|game|season|event|expansion|boarding|bus|train|day|vip|free|royal|gold|elite`
    + ')' + _CREDENTIAL_LABEL_END + '[ \\t]+$',
    'iu'
);
// Scripts that commonly attach particles to the preceding word without a space.
const _CREDENTIAL_ATTACHED_SCRIPTS = String.raw`\u0E00-\u0E7F`
    + String.raw`\u0E80-\u0EFF`
    + String.raw`\u1000-\u109F`
    + String.raw`\u1780-\u17FF`
    + String.raw`\u3040-\u30FF`
    + String.raw`\u3400-\u4DBF\u4E00-\u9FFF`
    + String.raw`\uAC00-\uD7AF\u1100-\u11FF`;
const _CREDENTIAL_CONNECTOR_TOKEN_RE = new RegExp(
    '^(?:[\\p{L}\\p{N}]{1,8}|[' + _CREDENTIAL_ATTACHED_SCRIPTS + ']{1,8})$',
    'u'
);
const _CREDENTIAL_COPULA_WORDS = new Set([
    'is', 'was', 'are', 'were', 'er', 'es', 'est', 'ist', 'é', 'är', 'to', 'je', 'este',
    'adalah', 'ialah', 'as', 'som', 'als', 'como', 'comme', 'for', 'til', 'till', 'med',
    'mit', 'avec', 'con', 'com', 'met', 'using', 'via', 'into', 'number', 'num', 'no'
]);
const _CREDENTIAL_PIN_BLOCKED_NOUNS = new Set([
    'message', 'messages', 'msg', 'post', 'posts', 'chat', 'channel', 'thread',
    'order', 'ticket', 'comment', 'reply', 'this', 'that', 'it'
]);
const _CREDENTIAL_BACKWARD_BLOCKERS = new Set([
    'not', 'no', 'wrong', 'incorrect', 'invalid', 'forgot', 'forgotten', 'lost', 'reset',
    'change', 'changed', 'update', 'updated', 'need', 'want', 'missing', 'expired',
    'failed', 'error', 'issue', 'problem', 'bug', 'what', 'why', 'where', 'when', 'how',
    'who', 'do', 'did', 'can', 'could', 'should', 'would'
]);
const _CREDENTIAL_LOGIN_CONTEXT_RE = new RegExp(
    _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`log(?:g(?:e|a|er)?|s)?[ \t-]*(?:in|ind|inn|på)|`
    + String.raw`sign[ \t-]*in|`
    + String.raw`kirjaudu|se[ \t]+connecter|connexion|`
    + String.raw`iniciar[ \t]+sesi[óo]n|acceder|entrar|`
    + String.raw`anmelden|einloggen|inloggen|accedi|`
    + String.raw`logowanie|zaloguj|p[řr]ihl[áa][šs]en[íi]|bejelentkez[ée]s|`
    + String.raw`войти|зайти|вход|увійти|`
    + String.raw`تسجيل[ \t]+الدخول|دخول|התחברות|ورود|`
    + String.raw`लॉग[ \t]*इन|লগ[ \t]*ইন|உள்நுழை|లాగిన్|`
    + String.raw`เข้าสู่ระบบ|đăng[ \t]+nhập|`
    + String.raw`masuk|log[ \t]+masuk|`
    + String.raw`登录|登入|ログイン|로그인|giriş|σύνδεση`
    + ')' + _CREDENTIAL_LABEL_END,
    'iu'
);
const _LOGIN_FAILURE_OR_NEGATION_RE = new RegExp(
    _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`can't|cant|cannot|couldn't|won't|wont|unable|fail(?:ed|s|ure)?|`
    + String.raw`errors?|issues?|problems?|trouble|bug|broken|stuck|ikke|nicht|`
    + String.raw`no[ \t]+puedo|n[ãa]o[ \t]+consigo`
    + ')' + _CREDENTIAL_LABEL_END,
    'iu'
);
const _LOGIN_INSTRUMENT_PREPOSITION_RE = new RegExp(
    _CREDENTIAL_LABEL_START + '(?:with|using|via|med|mit|avec|con|com|met|z|с)' + _CREDENTIAL_LABEL_END,
    'iu'
);
const _LOGIN_NON_SECRET_ENTITY_NOUNS = new Set([
    'ign', 'user', 'username', 'account', 'order', 'ticket', 'discord',
    'server', 'giveaway', 'player', 'nick', 'nickname', 'id', 'channel'
]);
const _CREDENTIAL_VALUE_TOKEN_RE = /[^\s\x00|]+/g;
const _CREDENTIAL_SENTENCE_END_RE = /[.!?。！？]+$/u;
const _CREDENTIAL_CLAUSE_END_RE = /[,;，；]$/u;
const _CREDENTIAL_SEPARATOR_TOKEN_RE = /^(?::|：|=|->|=>|—|–|-)+$/u;
const _SPLIT_OTP_RE = /^(?:\p{Nd}{3}[ -]\p{Nd}{3}|\p{Nd}{4}[ -]\p{Nd}{4})$/u;
const _HYPHEN_CODE_RE = /^[A-Za-z0-9]{4,6}(?:-[A-Za-z0-9]{4,6}){1,3}$/;
const _ISO_DATE_RE = /^\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}$/u;
const _CREDENTIAL_NON_SECRET_CODE_CONTEXT_RE = new RegExp(
    '(?:'
    + _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`promo(?:tion(?:al)?)?s?|discounts?|coupons?|vouchers?|gifts?|referrals?|invites?|invitations?|`
    + String.raw`sources?|barcodes?|qrs?|sales?|offers?|bonuses?|rewards?|loyalty|redeem|redemption|`
    + String.raw`links?|trades?|trading|friends?|trainers?|rooms?|lobb(?:y|ies)|match(?:es)?|part(?:y|ies)|`
    + String.raw`unions?|raids?|mystery[ \t]+gifts?|creators?|islands?|maps?|decks?|rentals?|alliances?|guilds?|clans?|`
    + String.raw`errors?|err|status(?:es)?|faults?|exits?|returns?|https?|responses?|diagnostics?|`
    + String.raw`encodings?|encryptions?|ciphers?|`
    + String.raw`zips?|postals?|postcodes?|areas?|countr(?:y|ies)|colors?|colours?|hex|products?|items?|models?|`
    + String.raw`trackings?|orders?|tickets?|plz|cep|`
    + String.raw`promo[çc][ãa]o|promocional|desconto|cupom|cup[óo]n|descuento|c[óo]digo\s+promocional|`
    + String.raw`r[ée]duction|remise|promotionnel|rabatt|gutschein|korting|actie|`
    + String.raw`intercambio|troca|[ée]change|tausch|scambio|amigo|ami|freund|`
    + String.raw`erreur|fehler|errore|ошибк[аи]|hata|b[łl][ąę]d|fejl|fel|`
    + String.raw`промокод|скидк[аи]|купон|`
    + String.raw`كوبون|خصم|كود\s+خصم|`
    + String.raw`קופון|הנחה|`
    + String.raw`كۇپون|`
    + String.raw`कूपन|छूट|কুপন|ਕੂਪਨ|કૂપન|கூப்பன்|కూపన్|ಕೂಪನ್|കൂപ്പൺ|`
    + String.raw`khuy[ếe]n\s*m[ãa]i|gi[ảa]m\s*gi[áa]|mã[ \t]+hóa|mã[ \t]+lỗi|`
    + String.raw`kupon|rabat|indirim|akcija|popust|`
    + String.raw`msimbo\s+(?:wa\s+)?promo|code\s+promo`
    + ')' + _CREDENTIAL_LABEL_END
    + '|쿠폰|할인|クーポン|割引|优惠|優惠|折扣|โปรโมชั่น|ส่วนลด|คูปอง'
    + ')',
    'iu'
);
const _PAIR_NON_SECRET_CONTEXT_RE = new RegExp(
    '(?:'
    + '(?<![\\p{L}\\p{N}_])(?<![' + _UNICODE_COMBINING_MARKS + '])(?:'
    + String.raw`promo(?:tion(?:al)?)?s?|discounts?|coupons?|vouchers?|gifts?|referrals?|invites?|invitations?|`
    + String.raw`sources?|barcodes?|qrs?|sales?|offers?|bonuses?|rewards?|loyalty|redeem|redemption|`
    + String.raw`promo[çc][ãa]o|promocional|desconto|cupom|cup[óo]n|descuento|c[óo]digo\s+promocional|`
    + String.raw`r[ée]duction|remise|promotionnel|rabatt|gutschein|korting|actie|`
    + String.raw`промокод|скидк[аи]|купон|`
    + String.raw`كوبون|خصم|كود\s+خصم|`
    + String.raw`קופון|הנחה|`
    + String.raw`كۇپون|`
    + String.raw`कूपन|छूट|কুপন|ਕੂਪਨ|કૂપન|கூப்பன்|కూపన్|ಕೂಪನ್|കൂപ്പൺ|`
    + String.raw`khuy[ếe]n\s*m[ãa]i|gi[ảa]m\s*gi[áa]|`
    + String.raw`kupon|rabat|indirim|akcija|popust|`
    + String.raw`msimbo\s+(?:wa\s+)?promo|code\s+promo`
    + ')(?![\\p{L}\\p{N}_])(?![' + _UNICODE_COMBINING_MARKS + '])'
    + '|쿠폰|할인|クーポン|割引|优惠|優惠|折扣|โปรโมชั่น|ส่วนลด|คูปอง'
    + ')',
    'iu'
);
const _CREDENTIAL_TYPE_ORDER = ['password', 'pin', '2fa_code'];
const _SENSITIVE_TYPE_ORDER = ['password', 'pin', '2fa_code', 'email', 'spoiler'];
const _CREDENTIAL_SYMBOL_CHARS = new Set([...'!@#$%^&*_=+/<>|~`']);
const _CREDENTIAL_PROSE_WORDS = new Set([
    'is', 'are', 'was', 'were', 'for', 'to', 'of', 'in', 'on', 'at', 'not', 'no', 'yes',
    'ok', 'okay', 'please', 'pls', 'plz', 'help', 'wrong', 'incorrect', 'invalid',
    'changed', 'updated', 'reset', 'different', 'same', 'missing', 'lost', 'forgotten',
    'forgot', 'locked', 'blocked', 'expired', 'working', 'broken', 'ready', 'here',
    'there', 'below', 'above', 'sent', 'dm', 'dmed', 'pm', 'private', 'none', 'n/a',
    'na', 'null', 'empty', 'blank', 'unknown', 'hidden', 'redacted', 'omitted', 'tbd',
    'tba', 'pending', 'later', 'required', 'needed', 'optional', 'short', 'long', 'weak',
    'strong', 'safe', 'unsafe', 'what', 'why', 'where', 'when', 'how', 'who', 'this',
    'that', 'it', 'still', 'already', 'also', 'now', 'too', 'very', 'info', 'details',
    'check', 'issue', 'problem', 'error', 'fixed', 'done', 'good', 'fine', 'new', 'old',
    'incorrecta', 'errada', 'falsch', 'faux', 'mal', 'неверный', 'неправильный', 'gabim',
    'glemt', 'glemte', 'feil', 'galt', 'gal', 'lang', 'kort', 'svak', 'sterk', 'riktig',
    'endret', 'byttet', 'mistet', 'borte', 'låst', 'sperret', 'utløpt', 'utgått', 'fungerer',
    'virker', 'ukjent', 'påkrevd', 'påkrævet', 'nødvendig', 'nødvendigt', 'krävs', 'behövs',
    'complex', 'simple', 'easy', 'hard', 'difficult', 'secure', 'random', 'memorable',
    'temporary', 'permanent', 'personal', 'correct', 'valid', 'visible', 'shown', 'given',
    'usual', 'current', 'previous', 'segura', 'seguro', 'correcta', 'correcto', 'válida',
    'válido', 'fácil', 'difícil', 'temporal', 'pessoal', 'correta', 'correto', 'sûr',
    'sure', 'valide', 'facile', 'temporaire', 'personnel', 'sicher', 'unsicher', 'richtig',
    'korrekt', 'gültig', 'einfach', 'schwierig', 'temporär', 'persönlich', 'sicura',
    'sicuro', 'corretto', 'valida', 'valido', 'temporanea', 'personale', 'veilig',
    'onveilig', 'juist', 'geldig', 'makkelijk', 'moeilijk', 'tijdelijk', 'persoonlijk',
    'bezpieczne', 'bezpieczny', 'poprawne', 'poprawny', 'ważne', 'ważny', 'łatwe', 'trudne',
    'tymczasowe', 'osobiste', 'bezpečné', 'bezpečný', 'správné', 'správný', 'platné',
    'platný', 'snadné', 'obtížné', 'dočasné', 'osobní', 'надежный', 'надёжный', 'неверен',
    'правильный', 'верный', 'действительный', 'простой', 'сложный', 'временный', 'личный',
    'безопасен', 'безопасный', 'yanlış', 'doğru', 'geçerli', 'kolay', 'zor', 'geçici',
    'kişisel', 'güvenli', 'güvensiz', 'آمنة', 'آمن', 'صحيحة', 'صحيح', 'خاطئة', 'خاطئ',
    'سهلة', 'صعبة', 'مؤقتة', 'شخصية', 'غير', '安全', '安全です', '안전', '안전합니다',
    'ปลอดภัย', 'an', 'toàn', 'đúng', 'sai', 'tạm', 'cá', 'nhân', 'aman', 'benar', 'salah',
    'mudah', 'sulit', 'sementara', 'pribadi', 'mali', 'tama', 'ligtas', 'madali', 'mahirap',
    'pansamantala', 'betul', 'sukar', 'peribadi', 'σωστός', 'λάθος', 'ασφαλής', 'εύκολος',
    'δύσκολος', 'προσωρινός', 'προσωπικός', 'грешен', 'правилен', 'сигурен', 'лесен',
    'труден', 'временен', 'личен', 'pogrešna', 'pogrešan', 'tačna', 'tačan', 'sigurna',
    'siguran', 'laka', 'teška', 'privremena', 'osobna', 'napačno', 'pravilno', 'varno',
    'lahko', 'težko', 'začasno', 'osebno', 'погрешна', 'точна', 'безбедна', 'лесна',
    'тешка', 'привремена', 'лична', 'neteisingas', 'teisingas', 'saugus', 'lengvas',
    'sunkus', 'laikinas', 'asmeninis', 'nepareiza', 'pareiza', 'droša', 'viegla', 'grūta',
    'pagaidu', 'personīga', 'vale', 'õige', 'turvaline', 'lihtne', 'raske', 'ajutine',
    'isiklik', 'väärä', 'oikea', 'turvallinen', 'helppo', 'vaikea', 'väliaikainen',
    'henkilökohtainen', 'fel', 'rätt', 'säker', 'lätt', 'svår', 'tillfällig', 'personlig',
    'forkert', 'rigtig', 'sikker', 'let', 'svær', 'midlertidig', 'vanskelig', 'rangt',
    'rétt', 'öruggt', 'auðvelt', 'erfitt', 'tímabundið', 'persónulegt', 'hibás', 'helyes',
    'biztonságos', 'könnyű', 'nehéz', 'ideiglenes', 'személyes', 'greșită', 'greșit',
    'corectă', 'corect', 'sigură', 'ușoară', 'greu', 'temporară', 'personală', 'gabim',
    'saktë', 'sigurt', 'lehtë', 'vështirë', 'përkohshme', 'personale', 'שגויה', 'שגוי',
    'נכונה', 'נכון', 'בטוחה', 'בטוח', 'קלה', 'קשה', 'זמנית', 'אישית', 'اشتباه', 'درست',
    'امن', 'آسان', 'سخت', 'موقت', 'شخصی', 'غلط', 'محفوظ', 'مشکل', 'عارضی', 'ذاتی', 'गलत',
    'सही', 'सुरक्षित', 'आसान', 'कठिन', 'अस्थायी', 'व्यक्तिगत', 'ভুল', 'সঠিক', 'নিরাপদ',
    'সহজ', 'কঠিন', 'অস্থায়ী', 'ব্যক্তিগত', 'ਗਲਤ', 'ਸਹੀ', 'ਸੁਰੱਖਿਅਤ', 'ਆਸਾਨ', 'ਔਖਾ',
    'ਅਸਥਾਈ', 'ਨਿੱਜੀ', 'ખોટું', 'સાચું', 'સુરક્ષિત', 'સરળ', 'મુશ્કેલ', 'કામચલાઉ', 'અંગત',
    'चुकीचा', 'बरोबर', 'सोपे', 'कठीण', 'तात्पुरते', 'वैयक्तिक', 'தவறு', 'சரி',
    'பாதுகாப்பான', 'எளிதான', 'கடினமான', 'தற்காலிக', 'தனிப்பட்ட', 'తప్పు', 'సరైన',
    'సురక్షిత', 'సులభ', 'కష్ట', 'తాత్కాలిక', 'వ్యక్తిగత', 'ತಪ್ಪು', 'ಸರಿ', 'ಸುರಕ್ಷಿತ',
    'ಸುಲಭ', 'ಕಷ್ಟ', 'ತಾತ್ಕಾಲಿಕ', 'ವೈಯಕ್ತಿಕ', 'തെറ്റ്', 'ശരി', 'സുരക്ഷിത', 'എളുപ്പം',
    'ബുദ്ധിമുട്ട്', 'താൽക്കാലിക', 'വ്യക്തിപരമായ', 'වැරදි', 'නිවැරදි', 'ආරක්ෂිත', 'පහසු',
    'අපහසු', 'තාවකාලික', 'පෞද්ගලික', 'सजिलो', 'गाह्रो', 'မှားယွင်း', 'မှန်', 'လုံခြုံ',
    'လွယ်', 'ခက်', 'ယာယီ', 'ကိုယ်ရေးကိုယ်တာ', 'ខុស', 'ត្រឹមត្រូវ', 'សុវត្ថិភាព', 'ងាយស្រួល',
    'ពិបាក', 'បណ្ដោះអាសន្ន', 'ផ្ទាល់ខ្លួន', 'ຜິດ', 'ຖືກ', 'ປອດໄພ', 'ງ່າຍ', 'ຍາກ', 'ຊົ່ວຄາວ',
    'ສ່ວນຕົວ', 'буруу', 'зөв', 'аюулгүй', 'хялбар', 'хэцүү', 'түр', 'хувийн', 'არასწორი',
    'სწორი', 'უსაფრთხო', 'მარტივი', 'რთული', 'დროებითი', 'პირადი', 'սխալ', 'ճիշտ',
    'անվտանգ', 'հեշտ', 'դժվար', 'ժամանակավոր', 'անձնական', 'təhlükəsiz', 'asan', 'çətin',
    'müvəqqəti', 'şəxsi', 'қате', 'дұрыс', 'қауіпсіз', 'оңай', 'қиын', 'уақытша', 'жеке',
    "noto'g'ri", "to'g'ri", 'xavfsiz', 'oson', 'qiyin', 'vaqtinchalik', 'shaxsiy',
    'verkeerd', 'reg', 'maklik', 'moeilik', 'tydelik', 'persoonlik', 'sahihi', 'salama',
    'rahisi', 'ngumu', 'binafsi', 'ስህተት', 'ትክክል', 'ቀላል', 'ከባድ', 'ጊዜያዊ', 'የግል', 'khalad',
    'sax', 'ammaan', 'fudud', 'adag', 'shakhsi',
    'unutulmuş', 'eski', 'yeni', 'zayıf', 'karmaşık',
    'منسية', 'قديمة', 'جديدة', 'ضعيفة', 'معقدة',
    'נשכחה', 'ישנה', 'חדשה', 'חלשה', 'מורכבת'
]);
const _CREDENTIAL_PROSE_STARTERS = new Set([
    'i', 'it', "it's", 'its', 'we', 'you', 'my', 'our', 'the', 'a', 'an', 'if',
    'wrong', 'incorrect', 'invalid', 'changed', 'reset', 'forgot', 'not', 'no', 'yes',
    'none', 'please', 'pls', 'plz', 'check', 'see', 'still', 'already', 'when',
    'where', 'why', 'what', 'how', 'who', 'doesnt', "doesn't", 'wont', "won't",
    'cant', "can't"
]);
const _PAIR_USERNAME_RE = /^[\p{L}][\p{L}\p{N}_.-]{2,63}$/u;
const _PAIR_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const _PAIR_SECRET_TOKEN_RE = /^[^\s\x00]{8,128}$/;
const _PAIR_NON_SECRET_RE = new RegExp(
    '^(?:'
    + String.raw`v?\p{Nd}+(?:\.\p{Nd}+)+`
    + String.raw`|\p{Nd}+(?:[.,:/-]\p{Nd}+)+`
    + String.raw`|(?:lvl|level|gen|cp|iv|ev|hp|atk|def|spa|spd|spe|exp|xp)\p{Nd}+`
    + String.raw`|(?:rank|top|floor|stage|quest|channel|room|part|step|day|week|month|year|page|slot|box|`
    + String.raw`route|wave|round|phase|tier|season|ladder|team|group|world|area|zone|episode|chapter|`
    + String.raw`act|badge|server|build|version|patch)\p{Nd}+`
    + String.raw`|\p{Nd}+[a-z]{1,4}`
    + String.raw`|\p{Nd}+(?:00+[a-z]+|[a-z]*(?:coins?|dollars?|pokedollars?|poke|euros?|yen|points?|pts|`
    + String.raw`mins?|minutes?|secs?|seconds?|hrs?|hours?|days?|weeks?|months?|years?|times?|fois|mal|`
    + String.raw`veces|vezes|volte|mons?|pokemon|levels?|lvls?|shinies|gems?|packs?|boxes|tickets?))`
    + String.raw`|[a-z]{1,3}\p{Nd}{4,}`
    + String.raw`|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`
    + String.raw`|[0-9a-f]{32,64}`
    + String.raw`|\p{Nd}{1,3}(?:\.\p{Nd}{1,3}){3}`
    + ')$',
    'iu'
);
const _PAIR_NAME_YEAR_RE = /^[\p{L}]{2,}(?:19|20)\p{Nd}{2}$/u;
const _PAIR_NON_VALUES = new Set([
    'hello', 'hi', 'hey', 'heya', 'yo', 'thanks', 'thank', 'thx', 'ty', 'bye',
    'goodbye', 'test', 'testing', 'example', 'sample', 'demo', 'lol', 'raid',
    'gym', 'trade', 'battle', 'pvp', 'pve', 'lfg', 'lf', 'wtb', 'wts', 'wtt',
    'server', 'room', 'world', 'promo', 'discount', 'coupon', 'referral',
    'invite', 'giveaway', 'source', 'failed', 'failure', 'success', 'order',
    'ticket', 'invoice', 'reference', 'ref', 'id', 'case', 'transaction',
    'payment', 'amount', 'price', 'total', 'code', 'kode',
    'inv', 'ord', 'tkt', 'txn', 'password', 'pass', 'passwd', 'pwd', 'pw',
    'pin', 'pincode', 'passcode', 'otp', '2fa', 'mfa', 'username', 'user',
    'login', 'account', 'credential', 'credentials', 'token', 'apikey', 'api',
    'ign', 'nick', 'nickname',
    'precio', 'paying', 'budget', 'buying', 'selling', 'offer', 'cost', 'worth',
    'need', 'want', 'catch', 'shiny', 'silver', 'gold',
    'hola', 'hallo', 'bonjour', 'salut', 'ciao', 'olá', 'ola', 'hei', 'hej',
    'привет', 'مرحبا', 'שלום', 'こんにちは', '안녕하세요', '你好', 'สวัสดี',
    'merhaba', 'cześć', 'czesc', 'dobry',
    ...IGNORED_SHORT_TOKENS,
    ...Object.values(_LATIN_STOPWORDS).flatMap(terms => [...terms])
]);
const _PAIR_GAME_TERMS = new Set(
    [...CASE_INSENSITIVE_TERMS, ...CONTEXTUAL_TERMS]
        .filter(term => term && term.trim())
        .map(term => term.trim().toLowerCase())
);
const _PAIR_CREDENTIAL_WORDS = new Set([
    'password', 'passwd', 'pass', 'pwd', 'secret', 'admin', 'root', 'login',
    'qwerty', 'letmein', 'welcome', 'changeme', 'hunter', 'master', 'default',
    'guest', 'access', 'private', 'token', 'key'
]);
const _USERNAME_LABEL_PATTERN = _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`user(?:[ \t_-]?name)?|login(?:[ \t_-]?name)?|account(?:[ \t_-]?name)?|`
    + String.raw`ign|in[ \t-]?game[ \t]+name|player[ \t_-]?name|`
    + String.raw`brukernavn|brugernavn|benutzername|gebruikersnaam|anv[äa]ndarnamn|`
    + String.raw`k[äa]ytt[äa]j[äa]tunnus|nom[ \t]+d'utilisateur|`
    + String.raw`nombre[ \t]+de[ \t]+usuario|nome[ \t]+utente|`
    + String.raw`nazwa[ \t]+u[żz]ytkownika|имя[ \t]+пользователя|`
    + String.raw`اسم[ \t]+المستخدم|שם[ \t]+משתמש|`
    + String.raw`ユーザー名|사용자[ \t]*이름|用户名|`
    + String.raw`ชื่อผู้ใช้|tên[ \t]+đăng[ \t]+nhập|kullanıcı[ \t]+adı`
    + ')' + _CREDENTIAL_LABEL_END;
const _USERNAME_LABEL_RE = new RegExp(
    '^(?:' + _USERNAME_LABEL_PATTERN + '[ \\t]*(?::|：|=|->|=>|—|–)?[ \\t]*(?<val>[^\\s\\x00]+))$',
    'diu'
);
const _USERNAME_LABEL_ONLY_RE = new RegExp(
    '^[ \\t]*(?:[-*+•>][ \\t]*)*[*_~]{0,4}' + _USERNAME_LABEL_PATTERN + '[*_~]{0,4}[ \\t]*:?[ \\t]*$',
    'iu'
);
const _PAIR_SEPARATOR_RE = /^(?<first>[^\s:|=]{3,64})[:|=](?<second>[^\s]{8,128})$/du;
const _PAIR_DOMAIN_PORT_RE = /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}:\p{Nd}/u;
const _LINE_BULLET_PREFIX_RE = /^[ \t]*(?:[-*+•>][ \t]+)+/u;
const _KNOWN_SECRET_PATTERNS = [
    /(?<![A-Za-z0-9_])mfa\.[A-Za-z0-9_-]{80,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])[MNO][A-Za-z0-9]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{60,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])whsec_[A-Za-z0-9]{32,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])(?:xox[baprs]|xapp|xoxe\.xox[bp])-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])ya29\.[A-Za-z0-9_-]{50,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])do[po]_v1_[0-9a-f]{64}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])gsk_[A-Za-z0-9]{40,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_])pypi-[A-Za-z0-9_-]{50,}(?![A-Za-z0-9_])/gu,
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/gu,
    /(?<!\p{Nd})\p{Nd}{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/gu,
    new RegExp(
        String.raw`-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----`
        + String.raw`[\s\S]{0,8192}?`
        + String.raw`(?:-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----|(?=\n?$))`,
        'gu'
    ),
    /Authorization[ \t]*:[ \t]*(?:Bearer|Basic)[ \t]+(?<secret>[A-Za-z0-9._~+/=-]{16,})/dgiu,
    /(?<![A-Za-z0-9+.-])(?:mysql|mariadb|postgres(?:ql)?|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp|sftp|ssh):\/\/[^\s<>@:]*:[^\s<>@]+@[^\s<>]+/giu
];

class CredentialSpan {
    constructor(start, end, category, spoiler = true) {
        this.start = start;
        this.end = end;
        this.category = category;
        this.spoiler = spoiler;
    }
}

const _CREDENTIAL_SPAN_PATTERNS = [_FENCED_CODE_RE, _INLINE_CODE_RE, _SPOILER_RE, _URL_RE];
const _PROMPT_EXCLUSIONS_RE = new RegExp(
    _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`wrong|incorrect|invalid|forgot|forgotten|lost|change[sd]?|changing|update[sd]?|updating|`
    + String.raw`reset(?:ting)?|work(?:ing)?|broken|bugs?|errors?|issues?|problems?|already[ \t]+sent|`
    + String.raw`spoilers?|don't|do[ \t]+not|dont|never|avoid|without|glemt|feil|gal|galt|forkert|fel`
    + ')' + _CREDENTIAL_LABEL_END,
    'iu'
);
const _PROMPT_MY_POSSESSIVE_RE = new RegExp(
    _CREDENTIAL_LABEL_START + String.raw`(?:my|min|mitt|mit|mi|mis|mon|ma|mes|meu|minha|mein|meine|mijn|moj|m[óo]j|мо[йяе])[ \t]+$`,
    'iu'
);
const _PROMPT_INTERROGATIVE_RE = new RegExp(
    _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`what(?:'s|s)?|which|could|can|would|do[ \t]+you[ \t]+have|have[ \t]+you|`
    + String.raw`hvad|hva|vad|mik[äa]|qu[ée]|quel(?:le)?|was|wie|welch(?:e[rs]?)?|wat|quale|jaki|co|`
    + String.raw`что|какой|какая|ما|מה|क्या|कौन|อะไร|뭐|무엇|何|什么|什麼`
    + ')' + _CREDENTIAL_LABEL_END,
    'iu'
);
const _PROMPT_REQUEST_RE = new RegExp(
    _CREDENTIAL_LABEL_START + '(?:'
    + String.raw`send(?:e|er|ing)?|give|drop|paste|post|share|provide|tell|enter|type|input|write|`
    + String.raw`need(?:s)?[ \t]+(?:the|your|a|an)|require[sd]?|pass[ \t]+me|`
    + String.raw`skicka|gi|ge|env[íi]a(?:r)?|envoyer|donne(?:r)?|gib|geben|schick(?:en)?|stuur|geef|`
    + String.raw`invia|dammi|podaj|wy[śs]lij|отправь|скинь|дай|напиши|أرسل|اعطني|שלח|תן|送って|教えて|보내|알려|发|傳|ส่ง`
    + ')' + _CREDENTIAL_LABEL_END,
    'iu'
);
const _ALPHA_CHAR_RE = /^\p{L}$/u;
const _DIGIT_CHAR_RE = /^\p{Nd}$/u;
const _ALNUM_CHAR_RE = /^[\p{L}\p{N}]$/u;
const _ALL_ALPHA_RE = /^\p{L}+$/u;
const _MARK_CHAR_RE = /^\p{M}$/u;
const _SPACE_CHAR_RE = /^\s$/;
const _NON_SPACE_RUN_RE = /\S+/g;
const _SCAN_WRAPPER_CHARS = '*_~`"\'()[]{}<>,;|';
const _SCAN_LEADING_SEP_RE = /^(?:[:：=]|->|=>|—|–|-)+/u;

function _isAlphaChar(ch) {
    return _ALPHA_CHAR_RE.test(ch);
}

function _isDigitChar(ch) {
    return _DIGIT_CHAR_RE.test(ch);
}

function _isAlnumChar(ch) {
    return _ALNUM_CHAR_RE.test(ch);
}

function _isAllAlpha(text) {
    return _ALL_ALPHA_RE.test(text);
}

// Length in Unicode code points, so an emoji or other astral character counts once.
function _charCount(text) {
    let count = text.length;
    for (let index = 0; index < text.length - 1; index += 1) {
        const code = text.charCodeAt(index);
        if (code >= 0xD800 && code <= 0xDBFF) {
            const next = text.charCodeAt(index + 1);
            if (next >= 0xDC00 && next <= 0xDFFF) {
                count -= 1;
                index += 1;
            }
        }
    }
    return count;
}

function _isAllDigit(text) {
    return text.length > 0 && /^\p{Nd}+$/u.test(text);
}

function _isUpperChar(ch) {
    return ch.toLowerCase() !== ch && ch.toUpperCase() === ch;
}

function _isLowerChar(ch) {
    return ch.toUpperCase() !== ch && ch.toLowerCase() === ch;
}

function _isSpaceChar(ch) {
    return _SPACE_CHAR_RE.test(ch);
}

function _stripChars(text, chars) {
    let start = 0;
    let end = text.length;
    while (start < end && chars.includes(text[start])) start += 1;
    while (end > start && chars.includes(text[end - 1])) end -= 1;
    return text.slice(start, end);
}

function _splitWhitespace(text) {
    const trimmed = String(text ?? '').trim();
    return trimmed ? trimmed.split(/\s+/) : [];
}

function _splitLinesKeepEnds(text) {
    const raw = String(text ?? '');
    const lines = [];
    let start = 0;
    for (let index = 0; index < raw.length; index += 1) {
        const ch = raw[index];
        let next = index + 1;
        if (ch === '\r') {
            next = raw[index + 1] === '\n' ? index + 2 : index + 1;
        } else if ('\n\v\f\x1c\x1d\x1e\x85\u2028\u2029'.includes(ch)) {
            next = index + 1;
        } else {
            continue;
        }
        lines.push(raw.slice(start, next));
        start = next;
        index = next - 1;
    }
    if (start < raw.length) lines.push(raw.slice(start));
    return lines;
}

function _splitLines(text) {
    return _splitLinesKeepEnds(text).map(line => line.replace(/[\r\n\v\f\x1c\x1d\x1e\x85\u2028\u2029]$/, ''));
}

function _leadingWhitespaceLength(text) {
    const match = /^\s*/.exec(text);
    return match ? match[0].length : 0;
}

function _trailingWhitespaceLength(text) {
    const match = /\s*$/.exec(text);
    return match ? match[0].length : 0;
}

function _rfindSub(text, sub, start, end) {
    const index = text.lastIndexOf(sub, end - sub.length);
    return index >= start ? index : -1;
}

function _pushRange(target, source, from, to) {
    for (let index = from; index < to; index += 1) target.push(source[index]);
}

const _GLOBAL_REGEX_CACHE = new WeakMap();
const _TEST_REGEX_CACHE = new WeakMap();
const _ANCHORED_REGEX_CACHE = new WeakMap();

// Shared module patterns keep lastIndex between uses, so matching runs on cached private copies.
function _cachedRegex(cache, pattern, build) {
    let regex = cache.get(pattern);
    if (!regex) {
        regex = build(pattern);
        cache.set(pattern, regex);
    }
    regex.lastIndex = 0;
    return regex;
}

function _hasMatch(pattern, text) {
    return _cachedRegex(_TEST_REGEX_CACHE, pattern,
        source => new RegExp(source.source, source.flags.replace(/[gy]/g, ''))).test(text);
}

function _eachMatch(pattern, text, from = 0, to = text.length) {
    const segment = from === 0 && to === text.length ? text : text.slice(from, to);
    const regex = _cachedRegex(_GLOBAL_REGEX_CACHE, pattern,
        source => new RegExp(source.source, source.flags.replace('y', '') + (source.global ? '' : 'g')));
    const matches = [];
    let match;
    while ((match = regex.exec(segment)) !== null) {
        matches.push({
            match,
            start: from + match.index,
            end: from + match.index + match[0].length,
            text: match[0]
        });
        if (match[0] === '') regex.lastIndex += 1;
    }
    return matches;
}

// Match a pattern anchored at the start of text.slice(start, end).
function _matchAt(pattern, text, start, end) {
    if (start > end) return null;
    const segment = text.slice(start, end);
    const regex = _cachedRegex(_ANCHORED_REGEX_CACHE, pattern,
        source => new RegExp('^(?:' + source.source + ')', source.flags.replace(/[gy]/g, '') + 'd'));
    const match = regex.exec(segment);
    if (!match) return null;
    const span = name => {
        const range = match.indices && match.indices.groups ? match.indices.groups[name] : null;
        return range ? { start: start + range[0], end: start + range[1] } : null;
    };
    return {
        start,
        end: start + match[0].length,
        text: match[0],
        groups: match.groups ?? {},
        span
    };
}

function _isNfcClusterContinuation(ch) {
    const code = ch.codePointAt(0);
    return _MARK_CHAR_RE.test(ch) || (code >= 0x1160 && code <= 0x11FF);
}

function _expandUnitOffsets(chars, starts, ends) {
    const unitStarts = [];
    const unitEnds = [];
    for (let index = 0; index < chars.length; index += 1) {
        const width = chars[index].length;
        for (let offset = 0; offset < width; offset += 1) {
            unitStarts.push(starts[index]);
            unitEnds.push(ends[index]);
        }
    }
    return [unitStarts, unitEnds];
}

function _prepareSanitizedWithOffsets(text, options = {}) {
    const ignorePlaceholders = options.ignorePlaceholders ?? false;
    const raw = String(text ?? '');
    if (!raw) return ['', null, null];
    const patterns = ignorePlaceholders
        ? [..._CREDENTIAL_SPAN_PATTERNS, _ANY_PLACEHOLDER_RE]
        : _CREDENTIAL_SPAN_PATTERNS;
    let curr;
    let currStarts;
    let currEnds;
    if (
        !raw.includes('\x00')
        && !_ZERO_WIDTH_RE.test(raw)
        && raw.normalize('NFC') === raw
    ) {
        if (!patterns.some(pattern => _hasMatch(pattern, raw))) {
            return [raw, null, null];
        }
        curr = raw;
        currStarts = Array.from({ length: raw.length }, (_, index) => index);
        currEnds = Array.from({ length: raw.length }, (_, index) => index + 1);
    } else {
        const filteredChars = [];
        const filteredStarts = [];
        const filteredEnds = [];
        for (let index = 0; index < raw.length;) {
            const code = raw.codePointAt(index);
            const ch = String.fromCodePoint(code);
            const width = ch.length;
            if (ch === '\x00' || _ZERO_WIDTH_RE.test(ch)) {
                index += width;
                continue;
            }
            filteredChars.push(ch);
            filteredStarts.push(index);
            filteredEnds.push(index + width);
            index += width;
        }
        const filteredText = filteredChars.join('');
        let normChars;
        let normStarts;
        let normEnds;
        if (filteredText.normalize('NFC') === filteredText) {
            normChars = filteredChars;
            normStarts = filteredStarts;
            normEnds = filteredEnds;
        } else {
            normChars = [];
            normStarts = [];
            normEnds = [];
            let clusterStartIndex = 0;
            for (let index = 0; index < filteredChars.length; index += 1) {
                if (index > clusterStartIndex && !_isNfcClusterContinuation(filteredChars[index])) {
                    const cluster = filteredChars.slice(clusterStartIndex, index).join('').normalize('NFC');
                    const oStart = filteredStarts[clusterStartIndex];
                    const oEnd = filteredEnds[index - 1];
                    for (const outChar of cluster) {
                        normChars.push(outChar);
                        normStarts.push(oStart);
                        normEnds.push(oEnd);
                    }
                    clusterStartIndex = index;
                }
            }
            if (clusterStartIndex < filteredChars.length) {
                const cluster = filteredChars.slice(clusterStartIndex).join('').normalize('NFC');
                const oStart = filteredStarts[clusterStartIndex];
                const oEnd = filteredEnds[filteredEnds.length - 1];
                for (const outChar of cluster) {
                    normChars.push(outChar);
                    normStarts.push(oStart);
                    normEnds.push(oEnd);
                }
            }
        }
        [currStarts, currEnds] = _expandUnitOffsets(normChars, normStarts, normEnds);
        curr = normChars.join('');
    }

    for (const pattern of patterns) {
        const matches = _eachMatch(pattern, curr);
        if (!matches.length) continue;
        const nextParts = [];
        const nextStarts = [];
        const nextEnds = [];
        let cursor = 0;
        for (const item of matches) {
            const mStart = item.start;
            const mEnd = item.end;
            if (mStart > cursor) {
                nextParts.push(curr.slice(cursor, mStart));
                _pushRange(nextStarts, currStarts, cursor, mStart);
                _pushRange(nextEnds, currEnds, cursor, mStart);
            }
            if (mEnd > mStart) {
                nextParts.push('\x00');
                nextStarts.push(currStarts[mStart]);
                nextEnds.push(currEnds[mEnd - 1]);
            }
            cursor = mEnd;
        }
        if (cursor < curr.length) {
            nextParts.push(curr.slice(cursor));
            _pushRange(nextStarts, currStarts, cursor, curr.length);
            _pushRange(nextEnds, currEnds, cursor, curr.length);
        }
        curr = nextParts.join('');
        currStarts = nextStarts;
        currEnds = nextEnds;
    }
    return [curr, currStarts, currEnds];
}

function _mapSpan(origStarts, origEnds, start, end) {
    if (origStarts === null || origStarts === undefined || origEnds === null || origEnds === undefined) {
        return [start, end];
    }
    if (start < 0 || end <= start || end > origStarts.length) return [0, 0];
    return [origStarts[start], origEnds[end - 1]];
}

function _stripMaskedForCredentialCheck(text, options = {}) {
    const [sanitized] = _prepareSanitizedWithOffsets(text, options);
    return sanitized;
}

function _shannonEntropy(text) {
    const length = _charCount(text);
    if (length <= 1) return 0.0;
    const counts = new Map();
    for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    let total = 0.0;
    for (const count of counts.values()) {
        const ratio = count / length;
        total += ratio * Math.log2(ratio);
    }
    return -total;
}

function _isPlausibleCredentialValue(token, options = {}) {
    const minLength = options.minLen ?? 2;
    const rawToken = String(token ?? '').trim();
    if (!rawToken || rawToken.endsWith('?') || rawToken.includes('\x00')) return false;
    const cleaned = rawToken.replace(/[,.;!]+$/, '');
    const length = _charCount(cleaned);
    if (length < minLength) return false;
    if (length < 4 && ![...cleaned].some(ch => _isAlnumChar(ch))) return false;
    const normalizedWord = cleaned.replace(_WORD_EDGE_PUNCT_RE, '').toLowerCase();
    if (normalizedWord && _CREDENTIAL_PROSE_WORDS.has(normalizedWord)) return false;
    return true;
}

function _isPlausibleCredentialLine(valueText) {
    const trimmed = String(valueText ?? '').trim();
    if (!trimmed || trimmed.endsWith('?')) return false;
    const tokens = _splitWhitespace(trimmed);
    if (!tokens.length) return false;
    if (tokens.length === 1) return _isPlausibleCredentialValue(tokens[0], { minLen: 2 });
    const firstWord = tokens[0].replace(_WORD_EDGE_PUNCT_RE, '').toLowerCase();
    const hasDigitOrSymbol = [...trimmed].some(
        ch => _isDigitChar(ch) || _CREDENTIAL_SYMBOL_CHARS.has(ch)
    );
    if (_CREDENTIAL_PROSE_STARTERS.has(firstWord) && !hasDigitOrSymbol) return false;
    return true;
}

function _hasInternalCaseTransition(token) {
    const alphaChars = [...token].filter(ch => _isAlphaChar(ch));
    if (alphaChars.length < 6) return false;
    for (let index = 1; index < alphaChars.length; index += 1) {
        if (_isLowerChar(alphaChars[index - 1]) && _isUpperChar(alphaChars[index])) return true;
    }
    return false;
}

function _looksLikeSecretValue(token, options = {}) {
    const hasLoginContext = options.hasLoginContext ?? false;
    const strongLabel = options.strongLabel ?? false;
    const cleaned = String(token ?? '').trim();
    const length = _charCount(cleaned);
    if (
        length < 6
        || length > 128
        || cleaned.endsWith('?')
        || cleaned.includes('\x00')
        || ![...cleaned].some(ch => _isAlphaChar(ch))
    ) {
        return false;
    }
    const normalizedWord = cleaned.replace(_WORD_EDGE_PUNCT_RE, '').toLowerCase();
    if (normalizedWord && _CREDENTIAL_PROSE_WORDS.has(normalizedWord)) return false;
    const chars = [...cleaned];
    const hasLower = chars.some(ch => _isLowerChar(ch));
    const hasUpper = chars.some(ch => _isUpperChar(ch));
    const hasDigit = chars.some(ch => _isDigitChar(ch));
    const hasSymbol = chars.some(ch => _CREDENTIAL_SYMBOL_CHARS.has(ch));
    if (hasDigit && hasLower && hasUpper) return true;
    if (hasDigit && hasLoginContext) return true;
    if (hasSymbol && hasDigit) return true;
    if (strongLabel) {
        if (hasSymbol) return true;
        if (_hasInternalCaseTransition(cleaned) && !_isPairGameTerm(cleaned)) return true;
        if (
            hasLower
            && hasUpper
            && length >= 10
            && _shannonEntropy(cleaned) >= 3.3
            && !_isPairGameTerm(cleaned)
        ) {
            return true;
        }
    }
    return false;
}

function _isHyphenBackupCode(token) {
    if (!_HYPHEN_CODE_RE.test(token) || _ISO_DATE_RE.test(token)) return false;
    const hasDigit = [...token].some(ch => _isDigitChar(ch));
    const hasAlpha = [...token].some(ch => _isAlphaChar(ch));
    return hasDigit && (hasAlpha || token.split('-').length - 1 >= 2);
}

function _codeCredentialCategory(value, options = {}) {
    const hasLoginContext = options.hasLoginContext ?? false;
    const cleaned = String(value ?? '').trim().replace(/[,.;!?]+$/, '');
    if (_charCount(cleaned) < 4 || !_isPlausibleCredentialValue(cleaned, { minLen: 4 })) return null;
    if (_SPLIT_OTP_RE.test(cleaned)) return '2fa_code';
    if (_isHyphenBackupCode(cleaned)) {
        return _isAllDigit(cleaned.replaceAll('-', '')) ? '2fa_code' : 'password';
    }
    if (_isAllDigit(cleaned)) return _charCount(cleaned) <= 8 ? '2fa_code' : 'password';
    if (!_looksLikeSecretValue(cleaned, { hasLoginContext })) return null;
    return 'password';
}

function _anchorKind(match) {
    const groups = match.groups ?? {};
    if (groups.l2fa || groups.l2fas) return '2fa_code';
    if (groups.lpin || groups.lpins) return 'pin';
    if (groups.lpw || groups.lpws) return 'password';
    if (groups.lapi) return 'api';
    if (groups.lwpin) return 'wpin';
    if (groups.lpass) return 'pass';
    return 'code';
}

function _hasNonSecretCodeContext(sanitized, labelStart, labelEnd, valueStart, options = {}) {
    const checkOuter = options.checkOuter ?? true;
    if (checkOuter) {
        let windowStart = Math.max(0, labelStart - 48);
        for (const sep of ['\n', '.', '!', '?']) {
            const index = _rfindSub(sanitized, sep, windowStart, labelStart);
            if (index !== -1) windowStart = Math.max(windowStart, index + 1);
        }
        for (let step = 0; step < 24; step += 1) {
            if (windowStart <= 0 || !_isAlnumChar(sanitized[windowStart - 1])) break;
            windowStart -= 1;
        }
        const before = sanitized.slice(windowStart, labelStart);
        if (_hasMatch(_CREDENTIAL_NON_SECRET_CODE_CONTEXT_RE, before)) return true;
        const afterLabel = sanitized.slice(labelStart, Math.min(sanitized.length, labelEnd + 24));
        if (_hasMatch(_CREDENTIAL_NON_SECRET_CODE_CONTEXT_RE, afterLabel)) return true;
    }
    if (valueStart > labelEnd) {
        const between = sanitized.slice(labelEnd, Math.min(sanitized.length, valueStart, labelEnd + 256));
        if (_hasMatch(_CREDENTIAL_NON_SECRET_CODE_CONTEXT_RE, between)) return true;
    }
    return false;
}

function _stripAttachedScriptPrefix(token) {
    const regex = new RegExp('^[' + _CREDENTIAL_ATTACHED_SCRIPTS + ']+(?=[A-Za-z0-9])', 'u');
    const match = regex.exec(token);
    return match ? token.slice(match[0].length) : token;
}

function _cleanScanToken(rawToken) {
    let token = _stripChars(rawToken, _SCAN_WRAPPER_CHARS);
    token = token.replace(_SCAN_LEADING_SEP_RE, '');
    const endsSentence = _CREDENTIAL_SENTENCE_END_RE.test(rawToken);
    const endsClause = _CREDENTIAL_CLAUSE_END_RE.test(rawToken);
    const cleaned = token.replace(_CREDENTIAL_SENTENCE_END_RE, '');
    return [token, cleaned, endsSentence, endsClause];
}

function _cleanScanTokenBounds(sanitized, tokStart, tokEnd) {
    let left = tokStart;
    let right = tokEnd;
    while (left < right && _SCAN_WRAPPER_CHARS.includes(sanitized[left])) left += 1;
    while (right > left && _SCAN_WRAPPER_CHARS.includes(sanitized[right - 1])) right -= 1;
    if (left < right && left === 0) {
        const leadSep = _matchAt(_SCAN_LEADING_SEP_RE, sanitized, left, right);
        if (leadSep) left = leadSep.end;
    }
    let cleanRight = right;
    if (cleanRight > left) {
        const tail = sanitized.slice(left, cleanRight);
        const trailEnd = _CREDENTIAL_SENTENCE_END_RE.exec(tail);
        if (trailEnd) cleanRight = left + trailEnd.index;
    }
    return [left, cleanRight];
}

function _classifyCandidateForAnchor(kind, cleaned, options = {}) {
    const hasLoginContext = options.hasLoginContext ?? false;
    const connectorCount = options.connectorCount ?? 0;
    const sawCopula = options.sawCopula ?? false;
    if (!cleaned || cleaned.includes('\x00') || cleaned.endsWith('?')) return null;
    const strongPw = kind === 'password' || (kind === 'pass' && sawCopula);
    if (kind === 'api') {
        return _isApiSecretValue(cleaned) ? 'password' : null;
    }
    if (kind === 'password' || kind === 'pin' || kind === '2fa_code') {
        if (_SPLIT_OTP_RE.test(cleaned)) {
            return kind === 'pin' ? 'pin' : (kind === '2fa_code' ? '2fa_code' : 'password');
        }
        if (_isHyphenBackupCode(cleaned)) return kind;
        if (_looksLikeSecretValue(cleaned, { hasLoginContext, strongLabel: kind === 'password' })) {
            return kind;
        }
        if (_isAllDigit(cleaned) && _charCount(cleaned) >= 4) return kind;
        if (
            connectorCount >= 1
            && _isPlausibleCredentialValue(cleaned, { minLen: 3 })
            && [...cleaned].some(ch => _isDigitChar(ch) || _CREDENTIAL_SYMBOL_CHARS.has(ch))
        ) {
            return kind;
        }
        return null;
    }
    if (kind === 'wpin') {
        if (!sawCopula) return null;
        if ((_isAllDigit(cleaned) && _charCount(cleaned) >= 4 && _charCount(cleaned) <= 12) || _SPLIT_OTP_RE.test(cleaned)) {
            return 'pin';
        }
        return null;
    }
    if (kind === 'pass') {
        if (!sawCopula) return null;
        if (_looksLikeSecretValue(cleaned, { hasLoginContext: true, strongLabel: true })) return 'password';
        if (_isAllDigit(cleaned) && _charCount(cleaned) >= 4) return 'password';
        return null;
    }
    if (_SPLIT_OTP_RE.test(cleaned)) return '2fa_code';
    if (_isHyphenBackupCode(cleaned)) {
        return _isAllDigit(cleaned.replaceAll('-', '')) ? '2fa_code' : 'password';
    }
    if (_looksLikeSecretValue(cleaned, { hasLoginContext })) return 'password';
    if (_isAllDigit(cleaned) && _charCount(cleaned) >= 4 && _charCount(cleaned) <= 8) return '2fa_code';
    return null;
}

function _trimExplicitTrailingPunct(sanitized, start, end, options = {}) {
    const stripExcl = options.stripExcl ?? false;
    const chars = stripExcl ? ',.;!?' : ',.;?';
    let newEnd = end;
    while (newEnd - start > 1 && chars.includes(sanitized[newEnd - 1])) newEnd -= 1;
    return newEnd;
}

function _scanForwardClause(sanitized, match, kind, lineEnd, options = {}) {
    const hasLoginContext = options.hasLoginContext ?? false;
    const matchStart = match.index;
    const matchEnd = match.index + match[0].length;
    const scanEnd = Math.min(lineEnd, matchEnd + 256);
    const tokenMatches = _eachMatch(_CREDENTIAL_VALUE_TOKEN_RE, sanitized, matchEnd, scanEnd).slice(0, 8);
    if (!tokenMatches.length) return null;
    if (kind === 'code' && _hasNonSecretCodeContext(sanitized, matchStart, matchEnd, matchEnd, { checkOuter: true })) {
        return null;
    }
    let connectorCount = 0;
    let sawCopula = false;
    for (let index = 0; index < tokenMatches.length; index += 1) {
        const tokenMatch = tokenMatches[index];
        const rawToken = tokenMatch.text;
        const [token, cleaned, endsSentence, endsClause] = _cleanScanToken(rawToken);
        if (!token || _CREDENTIAL_SEPARATOR_TOKEN_RE.test(token)) {
            if (token === '-') sawCopula = true;
            continue;
        }
        if (!cleaned) {
            if (endsSentence || endsClause) break;
            continue;
        }

        if (
            kind === 'code'
            && tokenMatch.start > matchEnd
            && _hasNonSecretCodeContext(sanitized, matchStart, matchEnd, tokenMatch.start, { checkOuter: false })
        ) {
            return null;
        }

        if (kind === 'wpin' && _CREDENTIAL_PIN_BLOCKED_NOUNS.has(_pairWord(cleaned))) return null;

        // Adjacent two-token split OTP codes such as "482 910" or "1234 5678".
        if (
            index + 1 < tokenMatches.length
            && _isAllDigit(cleaned)
            && (_charCount(cleaned) === 3 || _charCount(cleaned) === 4)
        ) {
            const nextMatch = tokenMatches[index + 1];
            const [, nextCleaned] = _cleanScanToken(nextMatch.text);
            if (_isAllDigit(nextCleaned) && _charCount(nextCleaned) === _charCount(cleaned)) {
                const combinedOtp = `${cleaned} ${nextCleaned}`;
                if (_SPLIT_OTP_RE.test(combinedOtp)) {
                    const [c0Start] = _cleanScanTokenBounds(sanitized, tokenMatch.start, tokenMatch.end);
                    const [, c1End] = _cleanScanTokenBounds(sanitized, nextMatch.start, nextMatch.end);
                    if (kind === 'wpin' && !sawCopula) {
                        // Fall through to per-token classification.
                    } else if (kind === '2fa_code' || kind === 'code') {
                        return ['2fa_code', c0Start, c1End];
                    } else if (kind === 'pin' || kind === 'wpin') {
                        return ['pin', c0Start, c1End];
                    } else if (kind === 'password') {
                        return ['password', c0Start, c1End];
                    }
                }
            }
        }

        const [cStart, cEnd] = _cleanScanTokenBounds(sanitized, tokenMatch.start, tokenMatch.end);
        const stripped = _stripAttachedScriptPrefix(cleaned);
        const candidates = [[cleaned, cStart, cEnd]];
        if (stripped && stripped !== cleaned) {
            const prefixLength = cleaned.length - stripped.length;
            candidates.push([stripped, cStart + prefixLength, cEnd]);
        }
        for (const [candidate, candStart, candEnd] of candidates) {
            const detected = _classifyCandidateForAnchor(kind, candidate, {
                hasLoginContext,
                connectorCount,
                sawCopula
            });
            if (detected && candStart < candEnd) return [detected, candStart, candEnd];
        }

        if (endsSentence || endsClause) break;
        if (_CREDENTIAL_CONNECTOR_TOKEN_RE.test(cleaned)) {
            connectorCount += 1;
            if (_CREDENTIAL_COPULA_WORDS.has(cleaned.toLowerCase())) sawCopula = true;
        } else if (kind === 'api') {
            break;
        }
    }
    return null;
}

function _scanBackwardClause(sanitized, match, kind, beforeStart, lineBefore, options = {}) {
    const hasLoginContext = options.hasLoginContext ?? false;
    if (kind === 'api') return null;
    const tailOffset = Math.max(0, lineBefore.length - 256);
    const tail = lineBefore.slice(tailOffset);
    const clause = tail.split(/[.!?;,。！？；，]/u).pop();
    const clauseStartInSanitized = beforeStart + lineBefore.length - clause.length;
    const rawTokenMatches = _eachMatch(_CREDENTIAL_VALUE_TOKEN_RE, clause, 0, clause.length);
    const rawTokens = rawTokenMatches.slice(-5);
    if (rawTokens.length < 2) return null;
    if (kind === 'code' && _hasNonSecretCodeContext(sanitized, match.index, match.index + match[0].length, match.index + match[0].length)) {
        return null;
    }
    const cleanedTokens = rawTokens.map(token => _cleanScanToken(token.text)[1]);
    if (cleanedTokens.some(tok => tok && _CREDENTIAL_BACKWARD_BLOCKERS.has(_pairWord(tok)))) return null;

    for (let gap = 1; gap < Math.min(4, cleanedTokens.length); gap += 1) {
        const connectorSlice = cleanedTokens.slice(-gap);
        if (!connectorSlice.every(
            tok => tok && (_CREDENTIAL_CONNECTOR_TOKEN_RE.test(tok) || tok === '-' || tok === ':' || tok === '=')
        )) {
            continue;
        }
        if (!connectorSlice.some(
            tok => _CREDENTIAL_COPULA_WORDS.has(tok.toLowerCase()) || tok === '-' || tok === ':' || tok === '='
        )) {
            continue;
        }
        const candMatch = rawTokens[rawTokens.length - (gap + 1)];
        const candidate = cleanedTokens[cleanedTokens.length - (gap + 1)];
        if (!candidate || candidate.includes('\x00')) continue;
        const [cStart, cEnd] = _cleanScanTokenBounds(
            sanitized,
            clauseStartInSanitized + candMatch.start,
            clauseStartInSanitized + candMatch.end
        );
        if (cStart >= cEnd) continue;
        if (kind === 'password' || kind === 'pass') {
            if (_looksLikeSecretValue(candidate, { hasLoginContext: true, strongLabel: true })) {
                return ['password', cStart, cEnd];
            }
        } else if (kind === '2fa_code') {
            if ((_isAllDigit(candidate) && _charCount(candidate) >= 4 && _charCount(candidate) <= 8)
                || _looksLikeSecretValue(candidate, { hasLoginContext: true })) {
                return ['2fa_code', cStart, cEnd];
            }
        } else if (kind === 'pin' || kind === 'wpin') {
            if (_isAllDigit(candidate) && _charCount(candidate) >= 4 && _charCount(candidate) <= 12) {
                return ['pin', cStart, cEnd];
            }
        } else if (kind === 'code') {
            const category = _codeCredentialCategory(candidate, { hasLoginContext });
            if (category) return [category, cStart, cEnd];
        }
    }
    return null;
}

function _loginContextSecretSpans(sanitized) {
    const spans = [];
    for (const context of _eachMatch(_CREDENTIAL_LOGIN_CONTEXT_RE, sanitized)) {
        const minStart = Math.max(0, context.start - 200);
        let clauseStart = context.start;
        while (clauseStart > minStart && !'.!?;,\r\n'.includes(sanitized[clauseStart - 1])) {
            clauseStart -= 1;
        }
        const maxEnd = Math.min(sanitized.length, context.end + 200);
        let clauseEnd = context.end;
        while (clauseEnd < maxEnd && !'.!?;,\r\n'.includes(sanitized[clauseEnd])) {
            clauseEnd += 1;
        }
        const clauseBefore = sanitized.slice(clauseStart, context.start);
        const clauseAfter = sanitized.slice(context.end, clauseEnd);
        if (_hasMatch(_LOGIN_FAILURE_OR_NEGATION_RE, clauseBefore)
            || _hasMatch(_LOGIN_FAILURE_OR_NEGATION_RE, clauseAfter)) {
            continue;
        }

        const strippedAfter = clauseAfter.replace(/^[ \t]+/, '');
        const hasSeparator = [':', '：', '=', '->', '=>'].some(prefix => strippedAfter.startsWith(prefix));
        if (!hasSeparator && !_hasMatch(_LOGIN_INSTRUMENT_PREPOSITION_RE, clauseAfter)) {
            continue;
        }

        const scanLimit = Math.min(clauseEnd, context.end + 56);
        const tokens = _eachMatch(_CREDENTIAL_VALUE_TOKEN_RE, sanitized, context.end, scanLimit).slice(0, 6);
        let prevWord = '';
        for (const tokenMatch of tokens) {
            const [, cleaned] = _cleanScanToken(tokenMatch.text);
            if (!cleaned || _CREDENTIAL_SEPARATOR_TOKEN_RE.test(cleaned)) continue;
            if (
                !_LOGIN_NON_SECRET_ENTITY_NOUNS.has(prevWord)
                && _looksLikeSecretValue(cleaned, { hasLoginContext: true })
            ) {
                const [cStart, cEnd] = _cleanScanTokenBounds(sanitized, tokenMatch.start, tokenMatch.end);
                if (cStart < cEnd) spans.push([cStart, cEnd]);
                break;
            }
            prevWord = _pairWord(cleaned);
        }
    }
    return spans;
}

function _stripPairEmphasis(token) {
    let stripped = token;
    let changed = true;
    while (changed) {
        changed = false;
        for (const marker of ['***', '**', '__', '~~', '*', '_']) {
            if (
                stripped.length > marker.length * 2
                && stripped.startsWith(marker)
                && stripped.endsWith(marker)
            ) {
                stripped = stripped.slice(marker.length, stripped.length - marker.length);
                changed = true;
                break;
            }
        }
    }
    return stripped;
}

function _pairWord(token) {
    return token.replace(_WORD_EDGE_PUNCT_RE, '').toLowerCase();
}

function _pairAlphaKey(token) {
    return [...token].filter(ch => _isAlphaChar(ch)).join('').toLowerCase();
}

function _isPairGameTerm(token) {
    const key = token.toLowerCase();
    const alphaKey = _pairAlphaKey(token);
    return _PAIR_GAME_TERMS.has(key) || (Boolean(alphaKey) && _PAIR_GAME_TERMS.has(alphaKey));
}

function _isPairUsername(token) {
    if (!token || token.endsWith('?') || token.includes('\x00')) return false;
    if (_PAIR_NON_SECRET_RE.test(token)) return false;
    const isEmail = _PAIR_EMAIL_RE.test(token);
    if (!isEmail && !_PAIR_USERNAME_RE.test(token)) return false;
    if (!isEmail) {
        let letters = 0;
        let digits = 0;
        for (const ch of token) {
            if (_isAlphaChar(ch)) letters += 1;
            else if (_isDigitChar(ch)) digits += 1;
        }
        if (letters < 2 || digits > letters) return false;
    }
    const word = _pairWord(token);
    const alphaKey = _pairAlphaKey(token);
    return (
        !_CREDENTIAL_PROSE_WORDS.has(word)
        && !_CREDENTIAL_PROSE_STARTERS.has(word)
        && !_PAIR_NON_VALUES.has(word)
        && !_CREDENTIAL_PROSE_WORDS.has(alphaKey)
        && !_PAIR_NON_VALUES.has(alphaKey)
        && !_PAIR_CREDENTIAL_WORDS.has(alphaKey)
    );
}

function _pairSecretStrength(token) {
    if (!token || token.endsWith('?') || token.includes('\x00')) return 0;
    const core = token.replace(/[.,;:!?]+$/, '');
    if (!_PAIR_SECRET_TOKEN_RE.test(core)) return 0;
    if (_PAIR_NON_SECRET_RE.test(core) || _PAIR_EMAIL_RE.test(core)) return 0;
    if (![...core].some(ch => _isAlphaChar(ch))) return 0;
    const alphaKey = _pairAlphaKey(core);
    if (!alphaKey || _PAIR_NON_VALUES.has(alphaKey)) return 0;
    const gameTerm = _PAIR_GAME_TERMS.has(alphaKey);
    const word = _pairWord(core);
    if (_CREDENTIAL_PROSE_WORDS.has(word) || _CREDENTIAL_PROSE_STARTERS.has(word)) return 0;
    const chars = [...core];
    const hasDigit = chars.some(ch => _isDigitChar(ch));
    if (!hasDigit) {
        const hasLower = chars.some(ch => _isLowerChar(ch));
        const hasUpper = chars.some(ch => _isUpperChar(ch));
        if (
            !gameTerm
            && _charCount(core) >= 12
            && hasLower
            && hasUpper
            && _shannonEntropy(core) >= 3.5
        ) {
            return 2;
        }
        return 0;
    }
    const symbolSource = token.replace(/[.,;:?]+$/, '');
    const hasSymbol = [...symbolSource].some(ch => !_isAlnumChar(ch) && !'._-'.includes(ch));
    const digitRuns = core.match(/\p{Nd}+/gu) ?? [];
    const digitCount = digitRuns.reduce((total, run) => total + _charCount(run), 0);
    let strength;
    if (hasSymbol || digitRuns.length >= 2) {
        strength = 2;
    } else if (digitCount >= 4 && digitCount / _charCount(core) >= 0.3) {
        strength = 2;
    } else {
        strength = 1;
    }
    if (gameTerm && strength < 2) return 0;
    return strength;
}

function _isStrongPairUsername(token) {
    if (!_isPairUsername(token)) return false;
    if (_PAIR_EMAIL_RE.test(token)) return true;
    if (_isPairGameTerm(token)) return false;
    if ([...token].some(ch => '@#$%^&*+=|~`'.includes(ch))) return false;
    if (/^[\p{L}]{2,}\p{Nd}+$/u.test(token)) return true;
    if ([...token].some(ch => '._-'.includes(ch))) return true;
    return _isAllAlpha(token) && _charCount(token) >= 6;
}

function _isNameLikeToken(token) {
    return _isAllAlpha(token) && token.length > 0 && _isUpperChar(String.fromCodePoint(token.codePointAt(0))) && !_isPairGameTerm(token);
}

function _weakSecretFitsUsername(secret, username) {
    const alphaKey = _pairAlphaKey(secret);
    for (const word of _PAIR_CREDENTIAL_WORDS) {
        if (alphaKey === word || alphaKey.startsWith(word) || alphaKey.endsWith(word)) return true;
    }
    if (_PAIR_NAME_YEAR_RE.test(secret) && _isNameLikeToken(username)) return false;
    return _isStrongPairUsername(username);
}

function _pairSecretRole(first, second, options = {}) {
    const usernameLabeled = options.usernameLabeled ?? false;
    const allowWeakReverse = options.allowWeakReverse ?? true;
    const firstToken = _stripPairEmphasis(String(first ?? '').trim());
    const secondToken = _stripPairEmphasis(String(second ?? '').trim());
    if (!firstToken || !secondToken) return null;
    if (_isPairUsername(firstToken)) {
        const strength = _pairSecretStrength(secondToken);
        if (strength === 2 || (
            strength === 1
            && (usernameLabeled || _weakSecretFitsUsername(secondToken, firstToken))
        )) {
            return 1;
        }
    }
    if (_isPairUsername(secondToken)) {
        const strength = _pairSecretStrength(firstToken);
        if (strength === 2 || (
            strength === 1
            && allowWeakReverse
            && (usernameLabeled || _weakSecretFitsUsername(firstToken, secondToken))
        )) {
            return 0;
        }
    }
    return null;
}

function _pairCategory(first, second, options = {}) {
    const usernameLabeled = options.usernameLabeled ?? false;
    const allowWeakReverse = options.allowWeakReverse ?? true;
    const role = _pairSecretRole(first, second, { usernameLabeled, allowWeakReverse });
    return role !== null ? 'password' : null;
}

function _stripPairEmphasisBounds(text, start, end) {
    let left = start;
    let right = end;
    let changed = true;
    while (changed) {
        changed = false;
        for (const marker of ['***', '**', '__', '~~', '*', '_']) {
            const markerLength = marker.length;
            if (
                right - left > markerLength * 2
                && text.slice(left, left + markerLength) === marker
                && text.slice(right - markerLength, right) === marker
            ) {
                left += markerLength;
                right -= markerLength;
                changed = true;
                break;
            }
        }
    }
    return [left, right];
}

function _linePairFragmentWithBounds(sanitized, lineStart, lineEnd) {
    const rawLine = sanitized.slice(lineStart, lineEnd);
    const leadWs = _leadingWhitespaceLength(rawLine);
    const trailWs = _trailingWhitespaceLength(rawLine);
    if (lineStart + leadWs >= lineEnd - trailWs) return null;
    let sStart = lineStart + leadWs;
    let sEnd = lineEnd - trailWs;
    const bullet = _LINE_BULLET_PREFIX_RE.exec(sanitized.slice(sStart, sEnd));
    if (bullet) sStart += bullet[0].length;
    if (sStart >= sEnd) return null;
    const toks = _eachMatch(_NON_SPACE_RUN_RE, sanitized, sStart, sEnd);
    if (toks.length === 1) {
        const [ts, te] = _stripPairEmphasisBounds(sanitized, toks[0].start, toks[0].end);
        const token = sanitized.slice(ts, te);
        if (!token || [':', '|', '='].some(separator => token.includes(separator))) return null;
        if (_isPairUsername(token) || _pairSecretStrength(token) > 0) return [token, ts, te, false];
        return null;
    }
    const stripped = sanitized.slice(sStart, sEnd);
    const match = _USERNAME_LABEL_RE.exec(stripped);
    if (!match) return null;
    const valRange = match.indices.groups.val;
    let vs = sStart + valRange[0];
    let ve = sStart + valRange[1];
    while (ve > vs && ',;'.includes(sanitized[ve - 1])) ve -= 1;
    [vs, ve] = _stripPairEmphasisBounds(sanitized, vs, ve);
    const value = sanitized.slice(vs, ve);
    return _isPairUsername(value) ? [value, vs, ve, true] : null;
}

function _linePairFragment(line) {
    const raw = String(line ?? '');
    const found = _linePairFragmentWithBounds(raw, 0, raw.length);
    if (!found) return null;
    return [found[0], found[3]];
}

function _separatorPairSpans(sanitized, lineStart, lineEnd) {
    const rawLine = sanitized.slice(lineStart, lineEnd);
    const leadWs = _leadingWhitespaceLength(rawLine);
    const trailWs = _trailingWhitespaceLength(rawLine);
    const sStart = lineStart + leadWs;
    const sEnd = lineEnd - trailWs;
    if (sStart >= sEnd || _PAIR_DOMAIN_PORT_RE.test(sanitized.slice(sStart, sEnd))) return [];
    const match = _PAIR_SEPARATOR_RE.exec(sanitized.slice(sStart, sEnd));
    if (!match) return [];
    const firstRange = match.indices.groups.first;
    const secondRange = match.indices.groups.second;
    const [fStart, fEnd] = _stripPairEmphasisBounds(sanitized, sStart + firstRange[0], sStart + firstRange[1]);
    const [secStart, secEnd] = _stripPairEmphasisBounds(sanitized, sStart + secondRange[0], sStart + secondRange[1]);
    const role = _pairSecretRole(sanitized.slice(fStart, fEnd), sanitized.slice(secStart, secEnd));
    if (role === null) return [];
    return [
        [fStart, fEnd, 'password', role === 0],
        [secStart, secEnd, 'password', role === 1]
    ];
}

function _unlabeledPairSpans(sanitized) {
    if (_hasMatch(_PAIR_NON_SECRET_CONTEXT_RE, sanitized)) return [];
    const lineRanges = [];
    let pos = 0;
    for (const rawLine of _splitLinesKeepEnds(sanitized)) {
        const strippedLine = rawLine.replace(/[\r\n]+$/, '');
        if (strippedLine.trim()) lineRanges.push([pos, pos + strippedLine.length]);
        pos += rawLine.length;
    }
    if (!lineRanges.length || lineRanges.length > 20) return [];

    const spans = [];
    for (const [lStart, lEnd] of lineRanges) {
        const sepSpans = _separatorPairSpans(sanitized, lStart, lEnd);
        if (sepSpans.length) spans.push(...sepSpans);
    }
    if (spans.length) return spans;

    if (lineRanges.length === 1) {
        const [lStart, lEnd] = lineRanges[0];
        const toks = _eachMatch(_NON_SPACE_RUN_RE, sanitized, lStart, lEnd);
        if (toks.length === 2) {
            const [s0, e0] = _stripPairEmphasisBounds(sanitized, toks[0].start, toks[0].end);
            const [s1, e1] = _stripPairEmphasisBounds(sanitized, toks[1].start, toks[1].end);
            const role = _pairSecretRole(sanitized.slice(s0, e0), sanitized.slice(s1, e1));
            if (role !== null) {
                return [
                    [s0, e0, 'password', role === 0],
                    [s1, e1, 'password', role === 1]
                ];
            }
        }
        return [];
    }

    const fragments = [];
    let pendingUsernameLabel = false;
    for (const [lStart, lEnd] of lineRanges) {
        const lineText = sanitized.slice(lStart, lEnd).trim();
        if (_USERNAME_LABEL_ONLY_RE.test(lineText)) {
            fragments.push(null);
            pendingUsernameLabel = true;
            continue;
        }
        let fragment = _linePairFragmentWithBounds(sanitized, lStart, lEnd);
        if (fragment !== null && pendingUsernameLabel && !fragment[3]) {
            fragment = [fragment[0], fragment[1], fragment[2], true];
        }
        pendingUsernameLabel = false;
        fragments.push(fragment);
    }

    for (let index = 0; index + 1 < fragments.length; index += 1) {
        const first = fragments[index];
        const second = fragments[index + 1];
        if (first && second) {
            const role = _pairSecretRole(first[0], second[0], { usernameLabeled: first[3] || second[3] });
            if (role !== null) {
                spans.push([first[1], first[2], 'password', role === 0]);
                spans.push([second[1], second[2], 'password', role === 1]);
                break;
            }
        }
    }
    return spans;
}

function _singleMessagePairFragment(text) {
    const lines = _splitLines(String(text ?? '')).map(line => line.trim()).filter(line => line);
    if (lines.length !== 1) return null;
    return _linePairFragment(lines[0]);
}

function _pendingLabeledLine(line) {
    let match = null;
    for (const candidate of _eachMatch(_CREDENTIAL_ANCHOR_RE, line)) match = candidate;
    if (match === null) return null;
    const prefix = line.slice(0, match.start);
    const after = line.slice(match.end);
    const emptyTail = _CREDENTIAL_EMPTY_TAIL_FULL_RE.exec(after);
    if (!emptyTail) return null;
    const hasSep = Boolean(emptyTail.groups.sep);
    if (hasSep || (
        _anchorKind(match.match) !== 'pass'
        && _CREDENTIAL_BARE_LINE_PREFIX_RE.test(prefix)
    )) {
        return line;
    }
    return null;
}

function _isApiSecretValue(token) {
    const cleaned = _stripChars(String(token ?? '').trim(), '"\'`');
    const length = _charCount(cleaned);
    if (length < 12 || [...cleaned].some(ch => _isSpaceChar(ch))) return false;
    if (_PAIR_NON_VALUES.has(_pairWord(cleaned)) || _PAIR_NON_VALUES.has(_pairAlphaKey(cleaned))) return false;
    if (_shannonEntropy(cleaned) < 2.2) return false;
    const chars = [...cleaned];
    const hasAlpha = chars.some(ch => _isAlphaChar(ch));
    const hasLower = chars.some(ch => _isLowerChar(ch));
    const hasUpper = chars.some(ch => _isUpperChar(ch));
    const hasDigit = chars.some(ch => _isDigitChar(ch));
    const hasSymbol = chars.some(ch => _CREDENTIAL_SYMBOL_CHARS.has(ch));
    if (hasAlpha && (hasDigit || hasSymbol) && (hasSymbol || length >= 16)) return true;
    return length >= 16 && hasLower && hasUpper && _shannonEntropy(cleaned) >= 3.5;
}

function _nextLineTokenSpan(sanitized, lineEndIndex) {
    if (lineEndIndex >= sanitized.length) return null;
    const nextStart = lineEndIndex + 1;
    const nextNl = sanitized.indexOf('\n', nextStart);
    const nextEnd = nextNl === -1 ? sanitized.length : nextNl;
    const line = sanitized.slice(nextStart, nextEnd);
    const lead = _leadingWhitespaceLength(line);
    const trail = _trailingWhitespaceLength(line);
    const s = nextStart + lead;
    const e = nextEnd - trail;
    if (s >= e || [...sanitized.slice(s, e)].some(ch => _isSpaceChar(ch))) return null;
    return [s, e];
}

function _evaluateExplicitValueSpan(sanitized, match, kind, valStart, valEnd, options = {}) {
    const hasLoginContext = options.hasLoginContext ?? false;
    const fromNextLine = options.fromNextLine ?? false;
    const rawSlice = sanitized.slice(valStart, valEnd);
    const pipeSplit = _CREDENTIAL_PIPE_FIELD_SPLIT_RE.exec(rawSlice);
    if (pipeSplit) valEnd = valStart + pipeSplit.index;

    let s = valStart;
    let e = valEnd;
    while (s < e && (_isSpaceChar(sanitized[s]) || sanitized[s] === '|')) s += 1;
    while (e > s && (_isSpaceChar(sanitized[e - 1]) || sanitized[e - 1] === '|')) e -= 1;
    if (s >= e) return null;
    const val = sanitized.slice(s, e);

    const toks = _eachMatch(_CREDENTIAL_VALUE_TOKEN_RE, sanitized, s, e).slice(0, 16);
    if (!toks.length) return null;

    if (kind === 'password' || kind === 'pin' || kind === '2fa_code') {
        const valid = fromNextLine
            ? _isPlausibleCredentialValue(val, { minLen: 2 })
            : _isPlausibleCredentialLine(val);
        if (!valid) return null;
        const t0 = toks[0];
        if (toks.length === 1) {
            const endPos = _trimExplicitTrailingPunct(sanitized, t0.start, t0.end, { stripExcl: kind !== 'password' });
            return [kind, t0.start, endPos];
        }
        const c0End = _trimExplicitTrailingPunct(sanitized, t0.start, t0.end, { stripExcl: true });
        const c0 = sanitized.slice(t0.start, c0End);
        const c1End = _trimExplicitTrailingPunct(sanitized, toks[1].start, toks[1].end, { stripExcl: true });
        const c1 = sanitized.slice(toks[1].start, c1End);
        if (_isAllDigit(c0) && _isAllDigit(c1) && _SPLIT_OTP_RE.test(`${c0} ${c1}`)) {
            return [kind, t0.start, c1End];
        }
        if (kind === 'pin' || kind === '2fa_code') {
            if (
                (_isAllDigit(c0) && _charCount(c0) >= 4 && _charCount(c0) <= 12)
                || _isHyphenBackupCode(c0)
                || _looksLikeSecretValue(c0, { hasLoginContext: true, strongLabel: true })
            ) {
                return [kind, t0.start, c0End];
            }
        } else {
            const rawT0 = t0.text;
            const pEnd = _trimExplicitTrailingPunct(sanitized, t0.start, t0.end, { stripExcl: false });
            const p0 = sanitized.slice(t0.start, pEnd);
            if (
                [',', ';', '.'].some(suffix => rawT0.endsWith(suffix))
                || _looksLikeSecretValue(c0, { hasLoginContext: true, strongLabel: true })
                || (_isAllDigit(p0) && _charCount(p0) >= 4)
                || (p0 && toks.length >= 2 && _CREDENTIAL_CONNECTOR_WORDS_SET.has(
                    toks[1].text.replace(_WORD_EDGE_PUNCT_RE, '').toLowerCase()
                ))
            ) {
                return ['password', t0.start, pEnd];
            }
        }
        for (const tok of toks.slice(0, -1)) {
            if (['.', '!', '?', ';'].some(suffix => tok.text.endsWith(suffix))) {
                return [kind, s, _trimExplicitTrailingPunct(sanitized, s, tok.end, { stripExcl: true })];
            }
        }
        return [kind, s, e];
    }

    if (kind === 'pass') {
        const commaIndex = val.indexOf(',');
        const semiIndex = val.indexOf(';');
        const candidates = [commaIndex, semiIndex].filter(index => index !== -1);
        const stop = candidates.length ? Math.min(...candidates) : val.length;
        const sub = val.slice(0, stop);
        const subMatch = /[^\s|]+/.exec(sub);
        if (!subMatch) return null;
        const ts = s + subMatch.index;
        const te = _trimExplicitTrailingPunct(sanitized, ts, s + subMatch.index + subMatch[0].length, { stripExcl: false });
        return _isPlausibleCredentialValue(sanitized.slice(ts, te), { minLen: 2 })
            ? ['password', ts, te]
            : null;
    }

    if (kind === 'wpin') {
        const t0 = toks[0];
        const c0End = _trimExplicitTrailingPunct(sanitized, t0.start, t0.end, { stripExcl: true });
        const c0 = sanitized.slice(t0.start, c0End);
        if (_isAllDigit(c0) && _charCount(c0) >= 4 && _charCount(c0) <= 12) return ['pin', t0.start, c0End];
        if (toks.length >= 2) {
            const c1End = _trimExplicitTrailingPunct(sanitized, toks[1].start, toks[1].end, { stripExcl: true });
            const c1 = sanitized.slice(toks[1].start, c1End);
            if (_SPLIT_OTP_RE.test(`${c0} ${c1}`)) return ['pin', t0.start, c1End];
        }
        return null;
    }

    if (kind === 'api') {
        const t0 = toks[0];
        let ts = t0.start;
        let te = t0.end;
        while (ts < te && '"\'`'.includes(sanitized[ts])) ts += 1;
        while (te > ts && '"\'`,.;!'.includes(sanitized[te - 1])) te -= 1;
        return _isApiSecretValue(sanitized.slice(ts, te)) ? ['password', ts, te] : null;
    }

    if (_hasNonSecretCodeContext(sanitized, match.index, match.index + match[0].length, match.index + match[0].length)) {
        return null;
    }
    const t0 = toks[0];
    const c0End = _trimExplicitTrailingPunct(sanitized, t0.start, t0.end, { stripExcl: true });
    const c0 = sanitized.slice(t0.start, c0End);
    if (toks.length >= 2) {
        const c1End = _trimExplicitTrailingPunct(sanitized, toks[1].start, toks[1].end, { stripExcl: true });
        const c1 = sanitized.slice(toks[1].start, c1End);
        if (_SPLIT_OTP_RE.test(`${c0} ${c1}`)) return ['2fa_code', t0.start, c1End];
    }
    const category = _codeCredentialCategory(c0, { hasLoginContext });
    return category ? [category, t0.start, c0End] : null;
}

const _CREDENTIAL_CONNECTOR_WORDS_SET = new Set([
    ..._CREDENTIAL_COPULA_WORDS,
    'and', 'og', 'och', 'und', 'et', 'y', 'e', 'then', 'please', 'pls', 'plz'
]);

function findCredentialSpans(text) {
    const raw = String(text ?? '');
    const [sanitized, origStarts, origEnds] = _prepareSanitizedWithOffsets(raw);
    if (!sanitized) return [];

    const rawSpans = [];
    const loginContext = _hasMatch(_CREDENTIAL_LOGIN_CONTEXT_RE, sanitized);
    let curLineStart = 0;
    let curLineEnd = -1;

    for (const match of _eachMatch(_CREDENTIAL_ANCHOR_RE, sanitized)) {
        const kind = _anchorKind(match.match);
        if (match.start > curLineEnd) {
            curLineStart = sanitized.lastIndexOf('\n', match.start - 1) + 1;
            curLineEnd = sanitized.indexOf('\n', match.end);
            if (curLineEnd === -1) curLineEnd = sanitized.length;
        } else if (match.end > curLineEnd) {
            curLineEnd = sanitized.indexOf('\n', match.end);
            if (curLineEnd === -1) curLineEnd = sanitized.length;
        }
        const effectiveLineEnd = (
            curLineEnd > match.end && sanitized[curLineEnd - 1] === '\r'
        ) ? curLineEnd - 1 : curLineEnd;
        const beforeStart = Math.max(curLineStart, match.start - 256);
        const lineBefore = sanitized.slice(beforeStart, match.start);

        if (kind === 'pass' && _hasMatch(_NON_SECRET_PASS_MODIFIER_RE, lineBefore.slice(-32))) {
            continue;
        }

        const isBarePrefix = (
            match.start - curLineStart <= 64
            && _CREDENTIAL_BARE_LINE_PREFIX_RE.test(sanitized.slice(curLineStart, match.start))
        );

        const sepMatch = _matchAt(_CREDENTIAL_SEPARATOR_PREFIX_RE, sanitized, match.end, effectiveLineEnd);
        if (sepMatch) {
            const valSpan = sepMatch.span('val');
            const detected = _evaluateExplicitValueSpan(
                sanitized,
                match.match,
                kind,
                valSpan.start,
                valSpan.end,
                { hasLoginContext: loginContext }
            );
            if (detected) {
                rawSpans.push([detected[1], detected[2], detected[0], true]);
                continue;
            }
        }

        const emptyTail = _matchAt(_CREDENTIAL_EMPTY_TAIL_RE, sanitized, match.end, effectiveLineEnd);
        if (emptyTail && emptyTail.end === effectiveLineEnd) {
            const hasSep = Boolean(emptyTail.groups.sep);
            if (hasSep || (kind !== 'pass' && isBarePrefix)) {
                const nextSpan = _nextLineTokenSpan(sanitized, curLineEnd);
                if (nextSpan) {
                    const detected = _evaluateExplicitValueSpan(
                        sanitized,
                        match.match,
                        kind,
                        nextSpan[0],
                        nextSpan[1],
                        { hasLoginContext: loginContext, fromNextLine: true }
                    );
                    if (detected) {
                        rawSpans.push([detected[1], detected[2], detected[0], true]);
                        continue;
                    }
                }
            }
        }

        if ((kind === 'password' || kind === 'pin' || kind === '2fa_code' || kind === 'api') && isBarePrefix) {
            const standalone = _matchAt(_CREDENTIAL_STANDALONE_TAIL_RE, sanitized, match.end, effectiveLineEnd);
            if (standalone && standalone.end === effectiveLineEnd) {
                const valRange = standalone.span('val');
                let vs = valRange.start;
                let ve = valRange.end;
                while (vs < ve && sanitized[vs] === '|') vs += 1;
                while (ve > vs && sanitized[ve - 1] === '|') ve -= 1;
                const value = sanitized.slice(vs, ve);
                if (kind === 'api') {
                    if (_isApiSecretValue(value)) {
                        rawSpans.push([vs, ve, 'password', true]);
                        continue;
                    }
                } else if (_isPlausibleCredentialValue(value, { minLen: 3 })) {
                    rawSpans.push([vs, ve, kind, true]);
                    continue;
                }
            }
        }

        const forward = _scanForwardClause(
            sanitized,
            match.match,
            kind,
            effectiveLineEnd,
            { hasLoginContext: loginContext }
        );
        if (forward) {
            rawSpans.push([forward[1], forward[2], forward[0], true]);
            continue;
        }

        const backward = _scanBackwardClause(
            sanitized,
            match.match,
            kind,
            beforeStart,
            lineBefore,
            { hasLoginContext: loginContext }
        );
        if (backward) {
            rawSpans.push([backward[1], backward[2], backward[0], true]);
        }
    }

    if (loginContext) {
        for (const [sStart, sEnd] of _loginContextSecretSpans(sanitized)) {
            rawSpans.push([sStart, sEnd, 'password', true]);
        }
    }

    for (const pattern of _KNOWN_SECRET_PATTERNS) {
        for (const item of _eachMatch(pattern, sanitized)) {
            const secretRange = item.match.indices && item.match.indices.groups
                ? item.match.indices.groups.secret
                : null;
            if (secretRange) {
                rawSpans.push([secretRange[0], secretRange[1], 'password', true]);
            } else {
                rawSpans.push([item.start, item.end, 'password', true]);
            }
        }
    }

    for (const [sStart, sEnd, category, spoiler] of _unlabeledPairSpans(sanitized)) {
        rawSpans.push([sStart, sEnd, category, spoiler]);
    }

    if (!rawSpans.length) return [];

    const mapped = [];
    for (const [sStart, sEnd, category, spoiler] of rawSpans) {
        if (sStart >= sEnd || sanitized.slice(sStart, sEnd).includes('\x00')) continue;
        const [oStart, oEnd] = _mapSpan(origStarts, origEnds, sStart, sEnd);
        if (oStart >= oEnd) continue;
        // Absorb broken unmatched ``||`` delimiters immediately abutting the unmasked secret.
        let start = oStart;
        let end = oEnd;
        if (spoiler) {
            if (start >= 2 && raw.slice(start - 2, start) === '||') start -= 2;
            if (end + 2 <= raw.length && raw.slice(end, end + 2) === '||') end += 2;
        }
        mapped.push(new CredentialSpan(start, end, category, spoiler));
    }

    // Keep spoiler spans ahead of non-spoiler spans and longer spans ahead of shorter ones at the same start.
    mapped.sort((left, right) => {
        if (left.start !== right.start) return left.start - right.start;
        if (left.spoiler !== right.spoiler) return left.spoiler ? -1 : 1;
        return (right.end - right.start) - (left.end - left.start);
    });
    const deduped = [];
    for (const span of mapped) {
        if (deduped.length && span.start < deduped[deduped.length - 1].end) {
            const last = deduped[deduped.length - 1];
            if (span.end > last.end && span.spoiler && !last.spoiler) {
                deduped[deduped.length - 1] = span;
            }
            continue;
        }
        deduped.push(span);
    }
    return deduped;
}

function detectCredentialTypes(text) {
    const found = new Set(findCredentialSpans(text).map(span => span.category));
    return _CREDENTIAL_TYPE_ORDER.filter(kind => found.has(kind));
}

function containsCredentials(text, options = {}) {
    const ignorePlaceholders = options.ignorePlaceholders ?? false;
    if (ignorePlaceholders && _ANY_PLACEHOLDER_RE.test(String(text ?? ''))) {
        // Placeholders are scrubbed when verifying a post-masking safety buffer.
        const sanitized = _stripMaskedForCredentialCheck(text, { ignorePlaceholders: true });
        return findCredentialSpans(sanitized).length > 0;
    }
    return findCredentialSpans(text).length > 0;
}

function detectCredentialPrompt(text) {
    const sanitized = _stripMaskedForCredentialCheck(text);
    if (!sanitized || _charCount(sanitized) > 400) return null;
    const nonEmptyLines = _splitLines(sanitized).map(line => line.trim()).filter(line => line);
    if (!nonEmptyLines.length || nonEmptyLines.length > 4) return null;
    if (findCredentialSpans(text).length > 0) return null;

    for (const rawClause of sanitized.split(/[\r\n.!?;。！？；]+/u)) {
        const clause = rawClause.trim();
        if (!clause) continue;
        const [anchor] = _eachMatch(_CREDENTIAL_ANCHOR_RE, clause);
        if (!anchor) continue;
        if (_hasMatch(_PROMPT_EXCLUSIONS_RE, clause)) continue;
        const before = clause.slice(0, anchor.start);
        if (_hasMatch(_PROMPT_MY_POSSESSIVE_RE, before.slice(-24))) continue;
        const kind = _anchorKind(anchor.match);
        if (kind === 'code' && _hasNonSecretCodeContext(
            clause, anchor.start, anchor.end, anchor.end, { checkOuter: true }
        )) {
            continue;
        }
        if (kind === 'wpin' && !_hasMatch(_CREDENTIAL_ANCHOR_RE, clause)) continue;
        // Question framing from the original segment, or an explicit request verb.
        const anchorPos = sanitized.indexOf(clause);
        const trailing = anchorPos !== -1
            ? sanitized.slice(anchorPos + clause.length, anchorPos + clause.length + 2)
            : '';
        const isQuestion = trailing.includes('?') || trailing.includes('？')
            || rawClause.includes('?') || rawClause.includes('？');
        const wordsCount = _splitWhitespace(clause).length;
        const hasInterrogative = _hasMatch(_PROMPT_INTERROGATIVE_RE, clause);
        const hasRequest = _hasMatch(_PROMPT_REQUEST_RE, clause);
        if (!(hasRequest || (isQuestion && (hasInterrogative || wordsCount <= 4)))) continue;
        if (kind === '2fa_code') return '2fa_code';
        if (kind === 'pin' || kind === 'wpin') return 'pin';
        if (kind === 'code') return 'code';
        return 'password';
    }
    return null;
}

function matchesCredentialPromptReply(promptCategory, replyText) {
    const sanitized = _stripMaskedForCredentialCheck(replyText);
    if (!sanitized || sanitized.includes('\x00') || _hasMatch(_PAIR_NON_SECRET_CONTEXT_RE, sanitized)) {
        return null;
    }
    const lines = _splitLines(sanitized).map(line => line.trim()).filter(line => line);
    if (lines.length !== 1) return null;
    const tokens = _splitWhitespace(lines[0]).map(part => _stripPairEmphasis(part)).filter(tok => tok);
    if (!tokens.length) return null;
    if (tokens.length === 2 && _SPLIT_OTP_RE.test(`${tokens[0]} ${tokens[1].replace(/[,.;!]+$/, '')}`)) {
        return promptCategory === 'pin' ? 'pin' : '2fa_code';
    }
    if (tokens.length !== 1) return null;
    const token = tokens[0];
    const length = _charCount(token);
    if (!token || token.endsWith('?') || length < 4 || length > 128) return null;
    const word = _pairWord(token);
    const alphaKey = _pairAlphaKey(token);
    if (
        _PAIR_NON_VALUES.has(word)
        || _PAIR_NON_VALUES.has(alphaKey)
        || _CREDENTIAL_PROSE_WORDS.has(word)
        || _isPairGameTerm(token)
        || _PAIR_NON_SECRET_RE.test(token)
    ) {
        return null;
    }

    if (_isAllDigit(token) && length >= 4 && length <= 10) {
        if (promptCategory === 'pin') return 'pin';
        if (promptCategory === '2fa_code' || promptCategory === 'code') return '2fa_code';
        return 'password';
    }
    if (_isHyphenBackupCode(token)) {
        return promptCategory === '2fa_code' || promptCategory === 'code' ? '2fa_code' : 'password';
    }
    if (
        (promptCategory === '2fa_code' || promptCategory === 'pin' || promptCategory === 'code')
        && [...token].some(ch => _isDigitChar(ch))
        && [...token].some(ch => _isAlphaChar(ch))
        && length >= 6
        && length <= 32
    ) {
        return promptCategory === '2fa_code' ? '2fa_code' : 'password';
    }
    if (promptCategory === 'password' || promptCategory === 'code') {
        if (_looksLikeSecretValue(token, { hasLoginContext: true, strongLabel: true })) return 'password';
    }
    return null;
}

function isCandidatePromptReply(text) {
    return ['password', '2fa_code', 'pin', 'code'].some(
        category => matchesCredentialPromptReply(category, text) !== null
    );
}

function isCandidatePairFollowup(text) {
    if (findCredentialSpans(text).length > 0) return false;
    const sanitized = _stripMaskedForCredentialCheck(text);
    if (!sanitized || sanitized.includes('\x00') || _hasMatch(_PAIR_NON_SECRET_CONTEXT_RE, sanitized)) {
        return false;
    }
    const lines = _splitLines(sanitized).map(line => line.trim()).filter(line => line);
    if (lines.length !== 1) return false;
    if (_singleMessagePairFragment(sanitized) !== null) return true;
    const tokens = _splitWhitespace(lines[0]);
    if (tokens.length !== 1) return false;
    const tok = _stripPairEmphasis(tokens[0]);
    const word = _pairWord(tok);
    if (
        !tok
        || tok.endsWith('?')
        || _PAIR_NON_VALUES.has(word)
        || _PAIR_NON_VALUES.has(_pairAlphaKey(tok))
        || _CREDENTIAL_PROSE_WORDS.has(word)
        || _isPairGameTerm(tok)
    ) {
        return false;
    }
    return _isPlausibleCredentialValue(tok, { minLen: 2 });
}

function detectMaskedSensitiveTypes(text) {
    const raw = String(text ?? '');
    if (!raw) return [];
    const cleaned = raw.replace(_FENCED_CODE_RE, ' ').replace(_INLINE_CODE_RE, ' ').replace(_SHOWDOWN_SET_RE, ' ');
    let hasSpoiler = false;
    const remainingParts = [];
    let lastEnd = 0;
    for (const match of _eachMatch(_SPOILER_OR_URL_RE, cleaned)) {
        remainingParts.push(cleaned.slice(lastEnd, match.start));
        if (match.match.groups && match.match.groups.spoiler) hasSpoiler = true;
        lastEnd = match.end;
    }
    remainingParts.push(cleaned.slice(lastEnd));
    const hasEmail = _hasMatch(_EMAIL_RE, remainingParts.join(' '));
    const found = [];
    if (hasEmail) found.push('email');
    if (hasSpoiler) found.push('spoiler');
    return found;
}

function detectSensitiveTypes(text) {
    const found = new Set([...detectCredentialTypes(text), ...detectMaskedSensitiveTypes(text)]);
    return _SENSITIVE_TYPE_ORDER.filter(kind => found.has(kind));
}

function detectCredentialPair(first, second) {
    const firstText = _stripMaskedForCredentialCheck(first);
    const secondText = _stripMaskedForCredentialCheck(second);
    if (!firstText || !secondText) return null;
    if (
        _hasMatch(_PAIR_NON_SECRET_CONTEXT_RE, firstText)
        || _hasMatch(_PAIR_NON_SECRET_CONTEXT_RE, secondText)
    ) {
        return null;
    }

    const firstLines = _splitLines(firstText).map(line => line.trim()).filter(line => line);
    const secondLines = _splitLines(secondText).map(line => line.trim()).filter(line => line);
    if (
        firstLines.length === 1
        && secondLines.length === 1
        && _splitWhitespace(secondLines[0]).length === 1
        && detectCredentialTypes(firstText).length === 0
        && _pendingLabeledLine(firstLines[0]) !== null
    ) {
        const combined = detectCredentialTypes(`${firstLines[0]}\n${secondLines[0]}`);
        if (combined.length) return combined[0];
    }

    const firstFragment = _singleMessagePairFragment(firstText);
    const secondFragment = _singleMessagePairFragment(secondText);
    if (!firstFragment || !secondFragment) return null;
    return _pairCategory(firstFragment[0], secondFragment[0], {
        usernameLabeled: firstFragment[1] || secondFragment[1],
        allowWeakReverse: false
    });
}

function credentialPairUsernameFragment(text) {
    const sanitized = _stripMaskedForCredentialCheck(text);
    if (!sanitized || _hasMatch(_PAIR_NON_SECRET_CONTEXT_RE, sanitized)) return null;
    if (_KNOWN_SECRET_PATTERNS.some(pattern => _hasMatch(pattern, sanitized))) return null;
    const lines = _splitLines(sanitized).map(line => line.trim()).filter(line => line);
    if (lines.length !== 1) return null;
    const fragment = _linePairFragment(lines[0]);
    if (!fragment || !_isStrongPairUsername(fragment[0])) return null;
    return fragment[0];
}

function credentialPairPendingFragment(text) {
    const username = credentialPairUsernameFragment(text);
    if (username) return username;
    const sanitized = _stripMaskedForCredentialCheck(text);
    if (!sanitized || _hasMatch(_PAIR_NON_SECRET_CONTEXT_RE, sanitized)) return null;
    if (detectCredentialTypes(sanitized).length) return null;
    const lines = _splitLines(sanitized).map(line => line.trim()).filter(line => line);
    if (lines.length !== 1) return null;
    const pendingLabel = _pendingLabeledLine(lines[0]);
    if (pendingLabel) return pendingLabel;
    const fragment = _linePairFragment(lines[0]);
    if (fragment && !fragment[1] && _pairSecretStrength(fragment[0]) === 2) {
        const token = fragment[0];
        const hasSymbol = [...token].some(ch => _CREDENTIAL_SYMBOL_CHARS.has(ch));
        const hasMixedCase = [...token].some(ch => _isUpperChar(ch)) && [...token].some(ch => _isLowerChar(ch));
        if (hasSymbol || hasMixedCase) return token;
    }
    return null;
}

function wrapSpoilerSecret(secret) {
    const raw = String(secret || '');
    const stripped = raw.trim();
    if (stripped.length >= 4 && stripped.startsWith('||') && stripped.endsWith('||')) return raw;
    const body = _stripChars(raw, '|');
    if (!body) return raw;
    let escaped = body.replaceAll('||', '\\||');
    if (escaped.startsWith('|')) escaped = '\\' + escaped;
    if (escaped.endsWith('|')) escaped = escaped.slice(0, -1) + '\\|';
    return `||${escaped}||`;
}

function detachEdgeDiscordTokens(text) {
    const raw = String(text || '');
    if (!raw) return ['', '', ''];
    let prefix = '';
    let core = raw;
    const lead = _LEADING_EDGE_TOKEN_RE.exec(core);
    if (lead) {
        const candidateCore = core.slice(lead[0].length);
        if (candidateCore.trim()) {
            prefix = lead[0];
            core = candidateCore;
        }
    }

    let suffix = '';
    const trail = _TRAILING_EDGE_TOKEN_RE.exec(core);
    if (trail) {
        const candidateCore = core.slice(0, trail.index);
        if (candidateCore.trim()) {
            suffix = trail[0];
            core = candidateCore;
        }
    }
    return [prefix, core, suffix];
}

function protectDiscordTokens(text, options = {}) {
    const maskCredentials = options.maskCredentials ?? true;
    const credentialIndicesOut = options.credentialIndicesOut ?? null;
    const tokens = [];

    const replaceToken = match => {
        const index = tokens.length;
        tokens.push(match);
        return `[[CC${index}]]`;
    };

    const raw = String(text || '');
    let protectedText;
    if (maskCredentials && raw) {
        const spans = findCredentialSpans(raw);
        if (spans.length) {
            const parts = [];
            let cursor = 0;
            for (const span of spans) {
                if (span.start > cursor) parts.push(raw.slice(cursor, span.start));
                const secretRaw = raw.slice(span.start, span.end);
                const index = tokens.length;
                tokens.push(span.spoiler ? wrapSpoilerSecret(secretRaw) : secretRaw);
                if (credentialIndicesOut !== null) credentialIndicesOut.add(index);
                parts.push(`[[CC${index}]]`);
                cursor = span.end;
            }
            if (cursor < raw.length) parts.push(raw.slice(cursor));
            protectedText = parts.join('');
        } else {
            protectedText = raw;
        }
    } else {
        protectedText = raw;
    }
    for (const pattern of _PROTECT_PATTERNS) {
        protectedText = protectedText.replace(pattern, replaceToken);
    }
    return [protectedText, tokens];
}

// Number() reads ASCII digits only, while translators may localize them ("०"). Digits of a script are
// ten consecutive code points, so a digit's value is the number of digits directly before it.
function _digitValue(ch) {
    if (ch >= '0' && ch <= '9') return Number(ch);
    let value = 0;
    while (value < 9 && _DIGIT_CHAR_RE.test(String.fromCodePoint(ch.codePointAt(0) - value - 1))) value += 1;
    return value;
}

// Rewrites placeholders that a translator damaged, and adds back the ones it dropped. A placeholder
// without a usable number gets its token back only when no other token could belong there. Otherwise it
// becomes "…", because guessing could swap two members or items. Tokens the translation no longer shows,
// such as a channel link or an item name, follow at the end. sourceText is the masked text that was
// translated; when the member typed something that looks like a placeholder, nothing is changed.
function repairPlaceholders(translatedText, tokens, sourceText) {
    const text = String(translatedText || '');
    if (!tokens.length || !text.trim()) return text;
    for (const [match] of String(sourceText || '').matchAll(_PLACEHOLDER_LIKE_RE)) {
        if (!_INTACT_PLACEHOLDER_RE.test(match)) return text;
    }
    const found = new Set();
    const pieces = [];
    let cursor = 0;
    let unnumbered = 0;
    for (const match of text.matchAll(_PLACEHOLDER_LIKE_RE)) {
        const digits = match[1] ?? match[2];
        const index = digits ? Number([...digits].map(_digitValue).join('')) : tokens.length;
        pieces.push(text.slice(cursor, match.index), index < tokens.length ? index : null);
        cursor = match.index + match[0].length;
        if (index < tokens.length) found.add(index);
        else unnumbered += 1;
    }

    const missing = [...tokens.keys()].filter(index => !found.has(index));
    const clear = new Set(tokens).size === 1
        || (new Set(missing.map(index => tokens[index])).size === 1 && unnumbered <= missing.length);
    const remaining = missing.values();
    const shown = new Set();
    const repaired = pieces.map(piece => {
        if (typeof piece === 'string') return piece;
        if (piece === null && !clear) return '…';
        const index = piece ?? remaining.next().value ?? 0;
        shown.add(tokens[index]);
        return `[[CC${index}]]`;
    }).join('') + text.slice(cursor);
    const lost = [];
    for (const index of missing) {
        if (shown.has(tokens[index])) continue;
        shown.add(tokens[index]);
        lost.push(`[[CC${index}]]`);
    }
    return lost.length ? `${repaired.trimEnd()} ${lost.join(' ')}` : repaired;
}

function restoreDiscordTokens(text, tokens, options = {}) {
    const requiredIndices = options.requiredIndices ?? null;
    const rawText = String(text || '');
    const restoredIndices = new Set();
    const parts = [];
    let cursor = 0;
    for (const match of _eachMatch(_PLACEHOLDER_TOKEN_RE, rawText)) {
        const mStart = match.start;
        const mEnd = match.end;
        if (mStart > cursor) parts.push(rawText.slice(cursor, mStart));
        const rawIndex = match.match[1] || match.match[2];
        const index = Number.parseInt(rawIndex, 10);
        if (index >= 0 && index < tokens.length) {
            restoredIndices.add(index);
            const token = tokens[index];
            const isSecretToken = (
                (requiredIndices !== null && requiredIndices.has(index))
                || (token.length >= 4 && token.startsWith('||') && token.endsWith('||'))
            );
            if (isSecretToken) {
                const prevChar = parts.length && parts[parts.length - 1]
                    ? parts[parts.length - 1].slice(-1)
                    : (mStart > 0 ? rawText[mStart - 1] : '');
                if (prevChar && (_isAlnumChar(prevChar) || prevChar === ':')) parts.push(' ');
            }
            parts.push(token);
            if (isSecretToken && mEnd < rawText.length) {
                const nextChar = rawText[mEnd];
                if (_isAlnumChar(nextChar)) parts.push(' ');
            }
        } else {
            parts.push(match.text);
        }
        cursor = mEnd;
    }
    if (cursor < rawText.length) parts.push(rawText.slice(cursor));
    let restored = parts.join('');
    if (requiredIndices && requiredIndices.size) {
        const missing = [...requiredIndices]
            .sort((left, right) => left - right)
            .filter(index => !restoredIndices.has(index) && index >= 0 && index < tokens.length)
            .map(index => tokens[index]);
        if (missing.length) {
            const sep = (!restored || restored.endsWith(' ') || restored.endsWith('\n') || restored.endsWith('\t'))
                ? ''
                : ' ';
            restored = `${restored}${sep}${missing.join(' ')}`;
        }
    }
    return neutralizeBroadcastMentions(restored);
}

function neutralizeBroadcastMentions(text) {
    return String(text || '')
        .replaceAll('@everyone', '@\u200beveryone')
        .replaceAll('@here', '@\u200bhere');
}

function stripNonTranslatableSegments(text) {
    const [protectedText] = protectDiscordTokens(text);
    let cleaned = protectedText.replace(_ANY_PLACEHOLDER_RE, ' ');
    cleaned = cleaned.replace(_PRO_AMOUNT_RE, ' ');
    return cleaned.replace(_WHITESPACE_RE, ' ').trim();
}

function hasTranslatableText(protectedText) {
    const remainder = String(protectedText || '').replace(_ANY_PLACEHOLDER_RE, ' ');
    return [...remainder].some(ch => _isAlphaChar(ch));
}

// Case-insensitive matching treats dotless ı as i and long ſ as s, as Python's re.IGNORECASE does.
function _isIgnorableWord(word) {
    return IGNORED_SHORT_TOKENS.has(word) || _isAllDigit(word)
        || _LAUGHTER_TOKEN_RE.test(word.replace(/ı/gu, 'i').replace(/ſ/gu, 's'));
}

// Whether the message starts or ends with one of the comma-separated markers as a separate word, ignoring case.
function hasSkipMarker(text, marker) {
    const fold = value => [...String(value ?? '')].map(_caseFoldChar).join('');
    const wanted = fold(marker).split(',').map(part => _splitWhitespace(part).join(' ')).filter(Boolean);
    if (!wanted.length) return false;
    const normalized = _splitWhitespace(fold(text)).join(' ');
    return wanted.some(item => normalized === item || normalized.startsWith(`${item} `) || normalized.endsWith(` ${item}`));
}

// Summarizes masked text for a rule's filters. `letters` counts every letter outside tokens and PRO
// amounts, weighted like shouldSkipTranslation. `chatter` is set when only chat words remain: the
// shared list when `builtin` is set, plus the rule's `skipWords`. `contentLetters` counts the letters
// outside those words, and `distinctiveLetters` is set when they include a non-Latin script or
// accented Latin letters, which identify a language reliably even in a short message.
function lessChatterView(protectedText, { builtin = true, skipWords = [], typos = false } = {}) {
    const remainder = String(protectedText ?? '').replace(_ANY_PLACEHOLDER_RE, ' ').replace(_PRO_AMOUNT_RE, ' ');
    const content = chatterCoverage(remainder, { builtin, custom: skipWords, typos })
        .filter(([, isChatter]) => !isChatter)
        .map(([word]) => word);
    return {
        chatter: Boolean(builtin || skipWords.length) && content.length === 0,
        letters: _weightedAlphaCount(remainder),
        contentLetters: _weightedAlphaCount(content.join(' ')),
        distinctiveLetters: content.some(word => [...word].some(ch => _isAlphaChar(ch) && ch.codePointAt(0) > 0x7F)),
    };
}

function _weightedAlphaCount(text) {
    let score = 0;
    for (const ch of text) {
        if (!_isAlphaChar(ch)) continue;
        const code = ch.codePointAt(0);
        if ((code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3400 && code <= 0x4DBF) || (code >= 0xAC00 && code <= 0xD7AF)) {
            score += 3;
        } else if (
            (code >= 0x3040 && code <= 0x30FF)
            || (code >= 0x31F0 && code <= 0x31FF)
            || (code >= 0x0E00 && code <= 0x0EFF)
            || (code >= 0x1000 && code <= 0x109F)
            || (code >= 0x1780 && code <= 0x17FF)
        ) {
            score += 2;
        } else {
            score += 1;
        }
    }
    return score;
}

// A message that would otherwise be translated is skipped when it starts or ends with options.skipMarker.
function shouldSkipTranslation(text, options = {}) {
    const minAlphaChars = Math.trunc(options.minAlphaChars ?? 3);
    const raw = String(text || '').trim();
    if (!raw) return { skip: true, reason: 'empty' };
    if (raw.startsWith('/') || raw.startsWith('!')) return { skip: true, reason: 'command' };

    const credIndices = new Set();
    const [protectedText] = protectDiscordTokens(raw, { credentialIndicesOut: credIndices });
    const hasCreds = credIndices.size > 0;
    const cleaned = protectedText
        .replace(_ANY_PLACEHOLDER_RE, ' ')
        .replace(_PRO_AMOUNT_RE, ' ')
        .replace(_WHITESPACE_RE, ' ')
        .trim();
    if (!cleaned) return { skip: true, reason: hasCreds ? 'credentials' : 'tokens_only' };

    const words = _splitWhitespace(cleaned).map(part => part.replace(_WORD_EDGE_PUNCT_RE, '').toLowerCase());
    const nonEmptyWords = words.filter(word => word);
    if (nonEmptyWords.length && nonEmptyWords.every(word => _isIgnorableWord(word))) {
        return { skip: true, reason: hasCreds ? 'credentials' : 'shorthand' };
    }

    let alphaScore = _weightedAlphaCount(cleaned);
    if (minAlphaChars <= 3 && alphaScore === 2 && nonEmptyWords.some(
        word => _MEANINGFUL_TWO_LETTER_WORDS.has(word)
    )) {
        alphaScore = 3;
    }
    if (alphaScore < Math.max(1, minAlphaChars)) {
        return { skip: true, reason: hasCreds ? 'credentials' : 'too_short' };
    }
    if (hasSkipMarker(raw, options.skipMarker)) return { skip: true, reason: 'skip_marker' };

    return { skip: false, reason: null };
}

// Full case folding for final sigma and sharp s, which toLowerCase() leaves unfolded; dotless i stays distinct.
function _caseFoldChar(ch) {
    const lower = ch.toLowerCase();
    if (lower === '\u00df') return 'ss';
    return lower.replaceAll('\u03c2', '\u03c3');
}

function _normalizedCompareText(text) {
    const decomposed = String(text || '').normalize('NFKD');
    const withoutMarks = [...decomposed].filter(ch => !_MARK_CHAR_RE.test(ch)).join('');
    return [...withoutMarks].filter(ch => _isAlnumChar(ch)).map(_caseFoldChar).join('');
}

function sameEffectiveText(original, translated) {
    const left = _normalizedCompareText(original);
    const right = _normalizedCompareText(translated);
    if (!left || !right) return true;
    return left === right;
}

function extractMessageText(message) {
    const content = String(message?.content || '').trim();
    if (content) return content;
    // messageSnapshots is a Collection keyed by message ID, so iterate its values rather than its entries.
    const snapshots = message?.messageSnapshots;
    for (const snapshot of typeof snapshots?.values === 'function' ? snapshots.values() : (snapshots || [])) {
        const snapContent = String(snapshot?.content || '').trim();
        if (snapContent) return snapContent;
    }
    return '';
}

// discord.js checks embed text limits in UTF-16 code units, so the limit uses String#length,
// and the cut never separates the two halves of a surrogate pair.
function fitEmbedText(text, limit = 3800) {
    const cleaned = String(text || '').trim();
    if (cleaned.length <= limit) return cleaned;
    let end = Math.max(0, limit - 3);
    const last = cleaned.charCodeAt(end - 1);
    if (end > 0 && last >= 0xD800 && last <= 0xDBFF) end -= 1;
    return cleaned.slice(0, end).replace(/\s+$/, '') + '...';
}

function safeAllowedMentions() {
    return { parse: [], repliedUser: false };
}

module.exports = {
    CredentialSpan,
    findCredentialSpans,
    detectCredentialTypes,
    containsCredentials,
    detectCredentialPrompt,
    matchesCredentialPromptReply,
    isCandidatePromptReply,
    isCandidatePairFollowup,
    detectMaskedSensitiveTypes,
    detectSensitiveTypes,
    detachEdgeDiscordTokens,
    protectDiscordTokens,
    repairPlaceholders,
    restoreDiscordTokens,
    neutralizeBroadcastMentions,
    stripNonTranslatableSegments,
    hasTranslatableText,
    hasSkipMarker,
    lessChatterView,
    shouldSkipTranslation,
    sameEffectiveText,
    extractMessageText,
    fitEmbedText,
    safeAllowedMentions,
    wrapSpoilerSecret,
    detectCredentialPair,
    credentialPairUsernameFragment,
    credentialPairPendingFragment,
    pairSecretStrength: _pairSecretStrength,
    IGNORED_SHORT_TOKENS
};



