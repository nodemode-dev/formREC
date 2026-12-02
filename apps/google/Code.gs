/**
 * FormRec for Google Workspace (Apps Script). Gmail compose: pick a recent recording and insert its GIF, linked to
 * the share page. Calendar: "Record for this meeting" opens FormRec's Meeting layout. Docs, Sheets and Slides: smart
 * chips for FormRec /v/ links. Every call to the FormRec relay carries the add-on's Google-signed ID token, which the
 * relay verifies (src/apps/google.ts).
 *
 * Set the script property RELAY_URL (Project Settings, Script properties) to the relay's origin, for example
 * https://rec.example.com, and replace RELAY_HOST in appsscript.json (see INSTALL.md).
 */

var ORANGE = '#f97316';

function relayBase_() {
  var url = PropertiesService.getScriptProperties().getProperty('RELAY_URL');
  if (!url) throw new Error('Set the RELAY_URL script property to your FormREC relay address.');
  return url.replace(/\/+$/, '');
}

/** GET /apps/google/<route> with the ID token; returns the parsed JSON or throws with the relay's message. */
function call_(route, params) {
  var query = Object.keys(params || {}).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
  }).join('&');
  var response = UrlFetchApp.fetch(relayBase_() + '/apps/google/' + route + (query ? '?' + query : ''), {
    method: 'get',
    headers: { Authorization: 'Bearer ' + ScriptApp.getIdentityToken() },
    muteHttpExceptions: true
  });
  var body = JSON.parse(response.getContentText() || '{}');
  if (response.getResponseCode() !== 200) throw new Error(body.error || ('FormREC answered ' + response.getResponseCode()));
  return body;
}

function errorCard_(error) {
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('FormREC'))
    .addSection(CardService.newCardSection().addWidget(CardService.newTextParagraph().setText(String(error.message || error))))
    .build();
}

function openLinkButton_(text, url) {
  return CardService.newTextButton().setText(text).setOpenLink(CardService.newOpenLink().setUrl(url));
}

function onHomepage() {
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('FormREC'))
    .addSection(CardService.newCardSection().addWidget(CardService.newTextParagraph().setText(
      'Insert recordings in Gmail, record for a Calendar event, and paste FormREC links into Docs, Sheets and Slides.')))
    .build();
}

/** Gmail compose: recent recordings, each with an Insert button, and Record new. */
function onGmailCompose() {
  try {
    var data = call_('recent', { limit: 8 });
    var section = CardService.newCardSection();
    data.recordings.forEach(function (r) {
      section.addWidget(CardService.newDecoratedText()
        .setText(r.title)
        .setBottomLabel(Math.round(r.durationMs / 1000) + ' s')
        .setButton(CardService.newTextButton().setText('Insert').setOnClickAction(
          CardService.newAction().setFunctionName('insertRecording').setParameters({ shareId: r.shareId }))));
    });
    if (data.recordings.length === 0) section.addWidget(CardService.newTextParagraph().setText('No shared recordings yet.'));
    var record = CardService.newCardSection().addWidget(openLinkButton_('Record new',
      relayBase_() + '/apps/google/open?link=' + encodeURIComponent(data.recorder)));
    return [CardService.newCardBuilder().setHeader(CardService.newCardHeader().setTitle('FormREC recordings')).addSection(section).addSection(record).build()];
  } catch (e) {
    return [errorCard_(e)];
  }
}

/** Inserts the GIF thumbnail, linked to the share page, at the cursor of the draft. */
function insertRecording(e) {
  var snippet = call_('insert', { shareId: e.parameters.shareId });
  return CardService.newUpdateDraftActionResponseBuilder()
    .setUpdateDraftBodyAction(CardService.newUpdateDraftBodyAction()
      .addUpdateContent(snippet.html, CardService.ContentType.MUTABLE_HTML)
      .setUpdateType(CardService.UpdateDraftBodyType.IN_PLACE_INSERT))
    .build();
}

/** Calendar event open: "Record for this meeting" opens the Meeting layout for the event. */
function onCalendarEventOpen(e) {
  try {
    var eventId = e.calendar.id;
    var title = 'Meeting';
    var start = 0;
    try {
      var event = CalendarApp.getCalendarById(e.calendar.calendarId).getEventById(eventId);
      if (event) { title = event.getTitle(); start = event.getStartTime().getTime(); }
    } catch (ignored) {
      // Without the title and start the link still opens the Meeting layout.
    }
    var data = call_('event', { eventId: eventId, start: start, title: title });
    return CardService.newCardBuilder()
      .setHeader(CardService.newCardHeader().setTitle('FormREC'))
      .addSection(CardService.newCardSection()
        .addWidget(CardService.newTextParagraph().setText(data.title))
        .addWidget(openLinkButton_('Record for this meeting', data.openUrl)))
      .build();
  } catch (err) {
    return errorCard_(err);
  }
}

/** Smart chip for a FormRec /v/ link: title, poster, summary, duration. */
function onLinkPreview(e) {
  var url = e.docs && e.docs.matchedUrl ? e.docs.matchedUrl.url : (e.sheets && e.sheets.matchedUrl ? e.sheets.matchedUrl.url : e.slides.matchedUrl.url);
  var info;
  try {
    info = call_('preview', { url: url });
  } catch (err) {
    info = { title: 'FormREC recording', summary: '', durationMs: 0 };
  }
  var section = CardService.newCardSection();
  if (info.posterUrl) section.addWidget(CardService.newImage().setImageUrl(info.posterUrl).setAltText(info.title));
  if (info.summary) section.addWidget(CardService.newTextParagraph().setText(info.summary));
  if (info.durationMs) section.addWidget(CardService.newDecoratedText().setText(Math.round(info.durationMs / 1000) + ' s'));
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle(info.title))
    .addSection(section)
    .build();
}
