// Google Apps Script Web App endpoint for Crow Control auto-translation.
// Deploy as a Web App ("Execute as: Me", "Who has access: Anyone") and set
// TRANSLATE_APPS_SCRIPT_URL in .env. Because Web Apps with "Anyone" access are
// reachable by URL, set Project Settings -> Script Properties ->
// TRANSLATE_SECRET_TOKEN and put the matching secret in TRANSLATE_APPS_SCRIPT_TOKEN.

function doPost(e) {
  try {
    var raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);

    var expectedToken = PropertiesService.getScriptProperties().getProperty('TRANSLATE_SECRET_TOKEN');
    if (expectedToken && payload.token !== expectedToken) {
      return jsonResponse({ ok: false, error: 'Unauthorized translation token' });
    }

    var text = String(payload.text || '');
    var target = String(payload.target || '').trim();
    var source = String(payload.source || '').trim();
    if (!text || !target) {
      return jsonResponse({ ok: false, error: 'Missing required text or target language' });
    }

    var translated = LanguageApp.translate(text, source, target);
    return jsonResponse({ ok: true, translatedText: translated });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
