/**
 * Small JSON files in the app's private Drive "appDataFolder" (scope drive.appdata). The folder is
 * hidden, not part of My Drive, not visible in the Drive change feed, and grants no access to the
 * owner's own files. Used for the Drive state file and the bounded "details" log of recent
 * notifications (for the Telegram «التفاصيل» button).
 */

function appDataFileId_(name, propKey) {
  var id = props_().getProperty(propKey);
  if (id) return id;
  var res = withRetry_(function () {
    return Drive.Files.list({ spaces: 'appDataFolder', q: "name = '" + name + "'", fields: 'files(id)', pageSize: 10 });
  }, 'drive.appdata.find');
  var f = (res.files || [])[0];
  if (f) props_().setProperty(propKey, f.id);
  return f ? f.id : null;
}

/** Read a JSON file; null if it does not exist. Throws if it exists but cannot be read. */
function appDataLoad_(name, propKey) {
  var id = appDataFileId_(name, propKey);
  if (!id) return null;
  var res = fetchJson_('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media', {
    method: 'get', headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
  });
  if (res.status === 404) {
    props_().deleteProperty(propKey);
    return null;
  }
  if (!res.ok || !res.body || typeof res.body !== 'object') throw new Error(name + ' unreadable (HTTP ' + res.status + ')');
  return res.body;
}

/** Replace the whole file content in one write (create it on first use). */
function appDataSave_(name, propKey, obj) {
  var blob = Utilities.newBlob(JSON.stringify(obj), 'application/json', name);
  var id = appDataFileId_(name, propKey);
  if (id) {
    withRetry_(function () { return Drive.Files.update({}, id, blob); }, 'drive.appdata.update');
    return id;
  }
  var created = withRetry_(function () {
    return Drive.Files.create({ name: name, parents: ['appDataFolder'], mimeType: 'application/json' }, blob, { fields: 'id' });
  }, 'drive.appdata.create');
  props_().setProperty(propKey, created.id);
  return created.id;
}
