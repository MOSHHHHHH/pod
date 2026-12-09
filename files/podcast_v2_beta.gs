/**
 * podcast_v2_beta.gs — גרסת בטא לשימוש אישי בלבד
 * =============
 * נקודת כניסה יחידה. הלוגיקה נטענת ישירות מ-GitHub בכל ריצה.
 * קובץ JS ב-Drive — לא נדרש.
 *
 * מבנה התיקיות ב-Drive (כולל קובץ podcasts.txt) נוצר אוטומטית בריצה
 * הראשונה — אין צורך להכין שום דבר מראש. אם podcasts.txt חסר (כולל
 * ריצה ראשונה-ראשונה, כשגם התיקייה הראשית לא קיימת עדיין), נוצר קובץ
 * ריק ונשלח למשתמש מייל חד-פעמי עם הנחיה להוספת ערוץ.
 */

// ── הרשאות נדרשות (if false = לא מתבצע, מאלץ בקשת scopes) ─────────
if (false) {
  DriveApp.getRootFolder().createFolder("").createFile("","").setTrashed(true);
  DriveApp.getFileById("").setTrashed(true);
  GmailApp.search("in:sent");
  GmailApp.sendEmail("","","");
  GmailApp.createLabel("");
  ScriptApp.newTrigger("setUp").timeBased().everyHours(1).create();
  ScriptApp.getOAuthToken();
  PropertiesService.getScriptProperties().setProperty("","");
  Session.getEffectiveUser().getEmail();
  UrlFetchApp.fetch("");
}

// ── קבועים ───────────────────────────────────────────────────────────
var MAIN_FOLDER_NAME = "פודקאסטים 2.0";
var SYS_FOLDER_NAME  = "קבצי מערכת";
var RSS_FILE_NAME    = "podcasts.txt";
var HOURLY_UID_KEY   = "HOURLY_TRIGGER_UID";
var GITHUB_JS_URL    = "https://cdn.jsdelivr.net/gh/MOSHHHHHH/pod@main/files/podcast_processor_v2_beta.js";

// The installed loader can record failures even before the processor is available.
function podkiLoadBetaProcessor(startTime) {
  var failures = [], delays = [350, 900, 2000];
  var code = null, outcome = 'failed';
  for (var attempt = 1; attempt <= 4; attempt++) {
    try {
      var response = UrlFetchApp.fetch(GITHUB_JS_URL, {muteHttpExceptions: true});
      var status = response.getResponseCode();
      if (status !== 200) throw new Error('HTTP ' + status);
      code = response.getContentText();
      if (code.indexOf('// PODKI BETA') !== 0) {
        code = null;
        throw new Error('Invalid beta processor response');
      }
      outcome = 'recovered';
      break;
    } catch (error) {
      var kind = podkiBootstrapKind(error);
      failures.push({error: error, kind: kind, attempt: attempt});
      if (kind === 'quota' || Date.now() - Number(startTime) > 310000) {
        outcome = 'deferred';
        break;
      }
      if (kind === 'permanent' || attempt === 4) break;
      Utilities.sleep(delays[attempt - 1]);
    }
  }
  if (failures.length) podkiSaveBootstrapErrors(failures, outcome);
  return code;
}

function podkiBootstrapKind(error) {
  var message = String(error.message || error);
  if (/HTTP 429|too many times in a short time|rate.?limit/i.test(message)) return 'throttled';
  if (/quota|too many times|execution time|מכס[הת]|מגבלת זמן/i.test(message)) return 'quota';
  if (/HTTP (408|5\d\d)|שגיאת שירות|service error|internal error|temporar|unavailable|connection|timeout|timed out/i.test(message)) return 'temporary';
  return 'permanent';
}

function podkiSaveBootstrapErrors(failures, outcome) {
  // Loader diagnostics are intentionally limited to service status and source frames.
  var entries = failures.map(function(failure) {
    var message = String(failure.error.message || '').match(/HTTP \d{3}|Invalid beta processor response|שגיאת שירות|Service error|quota|timed out|timeout/i);
    var stack = String(failure.error.stack || '').split('\n').map(function(line) {
      var frame = line.match(/^\s*at (?:podkiLoadBetaProcessor|setUp)\b[^\n]*?(?::\d+:\d+)?$/);
      return frame ? frame[0].replace(/https?:\/\/[^\s)]+/gi, '[url]') : '';
    }).filter(Boolean).join('\n');
    return JSON.stringify({timestamp: new Date().toISOString(), version: '4.0.2-beta',
      function: 'setUp', operation: 'load_beta_processor', attempt: failure.attempt,
      kind: failure.kind, outcome: outcome, message: message ? message[0] : 'Beta loader failed',
      stack: stack, context: {component: 'loader'}});
  });
  try {
    var props = PropertiesService.getUserProperties(), key = 'podki.error.bootstrap';
    var pending = (props.getProperty(key) || '').split('\n').filter(Boolean).concat(entries);
    props.setProperty(key, pending.slice(-12).join('\n'));
    if (outcome === 'failed' && Date.now() - Number(props.getProperty('podki.bootstrap.alert') || 0) > 86400000) {
      props.setProperty('podki.bootstrap.alert', String(Date.now()));
      try {
        MailApp.sendEmail({to: Session.getEffectiveUser().getEmail(), subject: '⚠️ פודקי — טעינת הבטא נכשלה',
          body: 'פודקי לא הצליח לטעון את גרסת הבטא. פרטי התקלה יעברו לקובץ השגיאות בדרייב לאחר חזרת השירות.\n\nhttps://moshhhhhh.github.io/pod/help.htm'});
      } catch (mailError) {
        Logger.log('Podki bootstrap alert could not be sent.');
      }
    }
  } catch (fallbackError) {
    entries.forEach(function(entry) { Logger.log(entry); });
  }
}

function setUp() {
  var startTime = new Date();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  var sysFolder;
  try {
    var code = podkiLoadBetaProcessor(startTime);
    if (code === null) return;
    // GAS eval exposes the processor's entry points in this scope.
    eval(code);
    _podkiRunStart = startTime;
    _podkiBootstrapLocked = true;
    try {
      podkiRetry('setUp', 'initialize_hourly_trigger', function() {
        var props = PropertiesService.getScriptProperties();
        var hourlyUid = props.getProperty(HOURLY_UID_KEY);
        var triggers = ScriptApp.getProjectTriggers();
        var hourly = triggers.filter(function(trigger) { return trigger.getUniqueId() === hourlyUid; })[0];
        if (!hourly) {
          hourly = triggers.filter(function(trigger) { return trigger.getHandlerFunction() === 'setUp'; })[0];
          if (!hourly) hourly = ScriptApp.newTrigger('setUp').timeBased().everyHours(1).create();
          props.setProperty(HOURLY_UID_KEY, hourly.getUniqueId());
        }
        triggers.forEach(function(trigger) {
          if (trigger.getUniqueId() !== hourly.getUniqueId()) ScriptApp.deleteTrigger(trigger);
        });
      });
      var rootFolder = podkiRetry('setUp', 'open_drive', function() { return DriveApp.getRootFolder(); });
      var mainFolder = getOrCreateFolder(rootFolder, MAIN_FOLDER_NAME);
      sysFolder = getOrCreateFolder(mainFolder, SYS_FOLDER_NAME);
      if (main(sysFolder, mainFolder)) Logger.log("🕐 נותרו משימות לטיפול. הן יטופלו בהרצה הבאה.");
    } catch (error) {
      var operation = error.podkiOperation || 'initialize_processor';
      podkiRecordError('setUp', operation, error);
      podkiNotifyFailure(operation, error);
      podkiFlushErrors(sysFolder);
    }
  } catch (error) {
    podkiSaveBootstrapErrors([{error: error, kind: podkiBootstrapKind(error), attempt: 1}], 'failed');
  } finally {
    lock.releaseLock();
  }
}
