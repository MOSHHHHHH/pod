const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const processor = readFileSync(join(__dirname, '../files/podcast_processor_v2_beta.js'), 'utf8');
const loader = readFileSync(join(__dirname, '../files/podcast_v2_beta.gs'), 'utf8');
const iterator = values => {
  let index = 0;
  return {hasNext: () => index < values.length, next: () => values[index++]};
};

function mockFolder() {
  const files = [];
  return {
    files,
    getFilesByName: name => iterator(files.filter(file => file.name === name)),
    getFiles: () => iterator(files),
    createFile(name, text) {
      const file = {
        name, text,
        getId: () => String(files.indexOf(file) + 1),
        getName: () => file.name,
        getMimeType: () => 'text/plain',
        setName: value => { file.name = value; },
        setContent: value => { file.text = value; },
        getBlob: () => ({getDataAsString: () => file.text})
      };
      files.push(file);
      return file;
    }
  };
}

function environment({loadProcessor = true} = {}) {
  const mails = [], waits = [], events = [], properties = new Map();
  const props = {
    getProperty: key => properties.get(key) ?? null,
    getProperties: () => Object.fromEntries(properties),
    setProperty: (key, value) => properties.set(key, value),
    deleteProperty: key => properties.delete(key)
  };
  let locked = false;
  const lock = {
    tryLock() {
      if (locked) return false;
      locked = true;
      return true;
    },
    releaseLock() { locked = false; }
  };
  const reports = [];
  const ctx = vm.createContext({
    Logger: {log: value => events.push(value)},
    Utilities: {
      getUuid: require("node:crypto").randomUUID,
      sleep: value => waits.push(value),
      newBlob: value => ({getBytes: () => [...Buffer.from(String(value), 'utf8')]}),
      computeDigest: (_, value) => createHash('sha256').update(value).digest().toJSON().data,
      base64EncodeWebSafe: value => Buffer.from(value).toString('base64url'),
      DigestAlgorithm: {SHA_256: 'sha256'},
      formatDate: value => value.toISOString().slice(0, 10)
    },
    LockService: {getScriptLock: () => lock},
    PropertiesService: {getUserProperties: () => props, getScriptProperties: () => props},
    MimeType: {PLAIN_TEXT: 'text/plain'},
    MailApp: {sendEmail: message => mails.push(message)},
    Session: {getEffectiveUser: () => ({getEmail: () => 'reader@example.test'})},
    ScriptApp: {getOAuthToken: () => 'token'},
    UrlFetchApp: {fetch(url,options) {
      assert.match(url,/formResponse$/);
      reports.push(JSON.parse(options.payload['entry.1201872396']));
      return {getResponseCode:()=>200,getContentText:()=>'/viewform?usp=form_confirm'};
    }}
  });
  if (loadProcessor) vm.runInContext(processor, ctx);
  return {ctx, reports, mails, waits, properties, events, lock};
}

test('Drive read and write failures recover in place, with attempts and no error email', () => {
  const {reports, ctx, mails, waits} = environment(), sys = mockFolder();
  const file = sys.createFile('download_history.json', '[]');
  const getBlob = file.getBlob, setContent = file.setContent;
  let reads = 0, writes = 0;
  file.getBlob = () => {
    if (++reads === 1) throw Error('שגיאת שירות: Drive');
    return getBlob();
  };
  file.setContent = text => {
    if (++writes <= 2) throw Error('שגיאת שירות: Drive');
    setContent(text);
  };
  ctx.runPodcastMain = folder => ctx.saveDownloadHistory(folder, [{url: 'https://example.test/episode'}]);
  ctx.main(sys, {});
  assert.deepEqual(waits, [350, 350, 900]);
  assert.equal(mails.length, 0);
  assert.equal(sys.files.filter(f => f.name === 'download_history.json').length, 1);
  assert.equal(JSON.parse(file.text).length, 1);
  const entries = reports.flatMap(r=>r.errors);
  assert.deepEqual(entries.map(e => [e.operation, e.attempt, e.outcome]), [
    ['read_before_write', 1, 'recovered'], ['set_state_content', 1, 'recovered'], ['set_state_content', 2, 'recovered']
  ]);
  assert.ok(entries.every(e => e.stack && e.version === '4.1.0-beta' && e.context.file === 'download_history.json'));
});

test('a persistent failure retries three times without immediate email', () => {
  const {reports, ctx, mails, waits} = environment(), sys = mockFolder();
  const file = sys.createFile('download_history.json', '[]');
  file.setContent = () => { throw Error('שגיאת שירות: Drive'); };
  ctx.runPodcastMain = folder => ctx.saveDownloadHistory(folder, [{url: 'episode'}]);
  ctx.main(sys, {});
  ctx.main(sys, {});
  assert.equal(file.text, '[]');
  assert.deepEqual(waits, [350, 900, 2000, 350, 900, 2000]);
  assert.equal(mails.length, 0);
  assert.equal(reports.flatMap(r=>r.errors).length, 8);
  assert.ok(reports.flatMap(r=>r.errors).every(e => e.outcome === 'failed'));
});

test('unconfirmed form submission is queued privately then drained once', () => {
  const {reports, ctx, properties, mails} = environment(), sys = mockFolder();
  const make = ctx.UrlFetchApp.fetch;
  ctx.UrlFetchApp.fetch = () => ({getResponseCode:()=>200,getContentText:()=>'<form>'});
  const error = new Error('Service error: Bearer xyz API_KEY=private email reader@example.test https://example.test/?token=abc');
  ctx.podkiRecordError('test', 'job', error);
  ctx.podkiFlushErrors(sys);
  assert.equal(mails.length, 0);
  const pending = properties.get('podki.error.pending0');
  assert.match(pending, /JOB_TEMPORARY/);
  assert.doesNotMatch(pending, /private|xyz|reader@example.test|example.test|token=abc/);
  ctx.UrlFetchApp.fetch = make;
  ctx.podkiFlushErrors(sys);
  ctx.podkiFlushErrors(sys);
  assert.equal(reports.flatMap(r=>r.errors).length, 1);
  assert.equal(properties.has("podki.error.pending0"),false);
  assert.equal(sys.files.length, 0);
});

test('range diagnostics exclude free text and runtime stops are counted once',()=>{
  const {ctx,reports}=environment();
  ctx.podkiRecordRuntimeLimit('downloadChunked','upload_chunk');
  ctx.podkiRecordRuntimeLimit('runPodcastMain','download_audio');
  ctx.podkiRecordError('runPodcastMain','download_audio',Error('HTTP 206 private subject'),'failed',
    {expectedBytes:15000,receivedBytes:790,difference:14210,url:'private'});
  ctx.podkiFlushErrors();
  assert.equal(reports.length,1);
  assert.equal(reports[0].errors.length,2);
  assert.equal(reports[0].errors[0].severity,'INFO');
  assert.equal(reports[0].errors[1].context.difference,14210);
  assert.doesNotMatch(JSON.stringify(reports),/private/);
});

test("large reports split into bounded JSON submissions",()=>{
  const {ctx,reports}=environment();
  for(let i=0;i<90;i++) ctx.podkiRecordError("test","job"+i,Error("private"));
  ctx.podkiFlushErrors();
  assert.ok(reports.length>1);
  assert.ok(reports.every(r=>Buffer.byteLength(JSON.stringify(r))<25000));
  assert.equal(reports.flatMap(r=>r.errors).length,90);
});

test('history failure preserves downloaded state across invocations even if audio is subsequently removed', () => {
  const {reports, ctx, properties} = environment(), sys = mockFolder();
  const feed = 'https://example.test/rss';
  sys.createFile('podcasts.txt', feed + '\n7');
  const item = {url: 'https://example.test/episode.mp3', rssUrl: feed,
    channelTitle: 'Example', episodeTitle: 'Test', folderName: 'Example', fileName: 'test.mp3'};
  sys.createFile('status_queue.json', JSON.stringify([item]));
  const history = sys.createFile('download_history.json', '[]');
  const save = history.setContent;
  history.setContent = () => { throw Error('Drive service error'); };
  const target = mockFolder();
  let downloaded = 0;
  ctx.scanFeed = () => {};
  ctx.getOrCreateFolder = () => target;
  ctx.getFreeStorageBytes = () => 10 * 1024 ** 3;
  ctx.checkSentMailbox = () => [];
  ctx.submitUserDataToForm = () => {};
  ctx.sendSubscriptionEmail = () => true;
  ctx.downloadAndSaveAudio = () => {
    downloaded++;
    return {success: true, fileId: target.createFile(item.fileName, 'audio').getId()};
  };
  ctx.main(sys, {});
  assert.equal(downloaded, 1);
  assert.ok(properties.get('podki.download.completed'));
  assert.equal(ctx.loadStatusQueue(sys)[0].completion.url, item.url);
  assert.equal(history.text, '[]');
  target.files.length = 0;
  history.setContent = save;
  ctx.main(sys, {});
  assert.equal(downloaded, 1);
  assert.equal(ctx.loadDownloadHistory(sys)[0].url, item.url);
  assert.equal(ctx.loadStatusQueue(sys).length, 0);
  assert.equal(properties.has('podki.download.completed'), false);
  assert.equal(Object.values(ctx._emailsData.weekly.channels)[0].items.length, 1);
});

test('state creation rechecks the name after a lost response and untracked duplicates are preserved', () => {
  const {ctx} = environment(), sys = mockFolder();
  const make = sys.createFile;
  sys.createFile = (name, content) => {
    make(name, content);
    throw Error('שגיאת שירות: Drive');
  };
  ctx.saveEmailsData(sys, {first: true});
  assert.equal(sys.files.length, 1);
  const duplicate = make('emails.json', '{"legacy":true}');
  ctx.saveEmailsData(sys, {second: true});
  assert.equal(sys.files[0].text, '{"second":true}');
  assert.equal(duplicate.name, 'emails.json');
  assert.equal(duplicate.text, '{"legacy":true}');
});

test('mail receipt suppresses resending after an ambiguous delivery and quota rejection permits a later send', () => {
  const {reports, ctx, mails} = environment();
  const message = {to: 'reader@example.test', subject: 'Status'};
  let attempts = 0;
  ctx.MailApp.sendEmail = value => {
    attempts++;
    mails.push(value);
    throw Error('Service error: Mail');
  };
  ctx.podkiDeliverMail(message, 'weekly:1:0');
  ctx.podkiDeliverMail(message, 'weekly:1:0');
  assert.equal(attempts, 1);
  ctx.MailApp.getRemainingDailyQuota = () => 0;
  assert.throws(() => ctx.podkiDeliverMail(message, 'weekly:1:1'), /מכסת/);
  assert.equal(attempts, 1);
  ctx.MailApp.getRemainingDailyQuota = () => 100;
  ctx.MailApp.sendEmail = value => mails.push(value);
  ctx.podkiDeliverMail(message, 'weekly:1:1');
  ctx.podkiDeliverMail(message, 'weekly:1:1');
  assert.equal(mails.length, 2);
});

test('quota, permanent failure and runtime exhaustion skip retries; elapsed budget does not break the lock', () => {
  const {reports, ctx, waits, mails, lock} = environment(), sys = mockFolder();
  let inside = 0;
  ctx.runPodcastMain = folder => {
    inside++;
    assert.equal(ctx.main(folder, {}), true);
    ctx._podkiRunStart = new Date(Date.now() - ctx.TIME_LIMIT_MS);
    ctx.podkiRetry('test', 'timed_operation', () => { throw Error('Temporary backend error'); });
  };
  ctx.main(sys, {});
  assert.equal(inside, 1);
  assert.equal(mails.length, 0);
  assert.equal(reports.flatMap(r=>r.errors)[0].outcome, 'deferred');
  assert.ok(lock.tryLock());
  lock.releaseLock();
  assert.throws(() => ctx.podkiRetry('test', 'quota', () => { throw Error('Daily quota exceeded'); }),
    error => error.podkiOutcome === 'deferred');
  assert.throws(() => ctx.podkiRetry('test', 'bad_data', () => { throw Error('HTTP 404'); }),
    error => error.podkiOutcome === 'failed');
  assert.deepEqual(waits, []);
});

test('HTTP GET retries temporary status and upload probes the session after an ambiguous PUT', () => {
  const {reports, ctx, waits} = environment();
  let gets = 0, puts = 0, probes = 0;
  const response = (code, extra = {}) => ({getResponseCode: () => code, ...extra});
  ctx.UrlFetchApp.fetch = (url, options) => {
    if (url === 'https://example.test/audio') {
      if (++gets === 1) return response(503);
      return response(206, {getContent: () => [1, 2, 3]});
    }
    if (options.headers['Content-Range'] === 'bytes */3') {
      probes++;
      return response(201, {getContentText: () => '{"id":"saved"}'});
    }
    puts++;
    throw Error('Service error: Drive');
  };
  const result = ctx.downloadChunked('https://example.test/audio', 'audio.mp3', 'audio/mpeg', null,
    3, new Date(), {uploadUrl: 'https://upload.example.test/session', offset: 0});
  assert.equal(result.fileId, 'saved');
  assert.equal(puts, 1);
  assert.equal(probes, 1);
  assert.deepEqual(waits, [350, 350]);
});

test('updated beta loader recovers from CDN errors and reports startup attempts to Forms', () => {
  const {reports, ctx, mails, waits, properties} = environment({loadProcessor: false});
  const sys = mockFolder();
  const main = {getFoldersByName: () => iterator([sys])};
  ctx.DriveApp = {getRootFolder: () => ({getFoldersByName: () => iterator([main])})};
  ctx.ScriptApp.getProjectTriggers = () => [{getUniqueId: () => 'hour'}];
  properties.set('HOURLY_TRIGGER_UID', 'hour');
  let loads = 0;
  const post = ctx.UrlFetchApp.fetch;
  ctx.UrlFetchApp.fetch = (url,opt) => url.endsWith("formResponse") ? post(url,opt) : ({
    getResponseCode: () => ++loads === 1 ? 503 : 200,
    getContentText: () => processor + '\nrunPodcastMain = function() { return false; };'
  });
  vm.runInContext(loader, ctx);
  ctx.setUp();
  assert.deepEqual(waits, [350]);
  assert.equal(mails.length, 0);
  assert.equal(reports.flatMap(r=>r.errors)[0].operation, 'load_beta_processor');
  assert.equal(reports.flatMap(r=>r.errors)[0].outcome, 'recovered');
  assert.equal(properties.has('podki.error.bootstrap'), false);
});

test('an unreadable or invalid history file is never treated as empty and overwritten', () => {
  const {reports, ctx, waits} = environment(), sys = mockFolder();
  const file = sys.createFile('download_history.json', '{"invalid":true}');
  assert.throws(() => ctx.loadDownloadHistory(sys), /Invalid state structure/);
  assert.equal(file.text, '{"invalid":true}');
  file.getBlob = () => { throw Error('Drive service error'); };
  assert.throws(() => ctx.loadDownloadHistory(sys), /Drive service error/);
  assert.equal(file.text, '{"invalid":true}');
  assert.deepEqual(waits, [350, 900, 2000]);
});

test('updated loader deduplicates terminal CDN notifications and preserves attempts without Drive', () => {
  const {reports, ctx, mails, waits, properties} = environment({loadProcessor: false});
  ctx.UrlFetchApp.fetch = () => ({getResponseCode: () => 503});
  vm.runInContext(loader, ctx);
  ctx.setUp();
  ctx.setUp();
  assert.equal(mails.length, 1);
  assert.deepEqual(waits, [350, 900, 2000, 350, 900, 2000]);
  const entries = properties.get('podki.error.bootstrap').split('\n').map(line => JSON.parse(line));
  assert.equal(entries.length, 8);
  assert.ok(entries.every(entry => entry.outcome === 'failed' && entry.message === 'HTTP 503'));
});

function rotation() {
  const env = environment(), {ctx} = env, sys = mockFolder(), create = sys.createFile;
  let id = 0;
  const removed = [], options = {status:204, meta:{}};
  ctx.Utilities.Charset = {UTF_8:'UTF-8'};
  ctx.Utilities.getUuid = () => 'stage-' + (++id);
  sys.getName = () => 'קבצי מערכת';
  sys.getId = () => 'parent';
  sys.createFile = (name,text) => {
    const f = create(name,text), seq = ++id;
    f.getId = () => 'file-' + seq;
    f.getDateCreated = f.getLastUpdated = () => new Date(seq);
    f.getSize = () => Buffer.byteLength(f.text);
    return f;
  };
  ctx.UrlFetchApp.fetch = (url,request) => {
    const file = sys.files.find(f => url.split('?')[0].endsWith('/'+f.getId()));
    assert.ok(file);
    assert.equal(request.headers.Authorization,'Bearer token');
    if (request.method === 'delete') {
      removed.push(file.getId());
      if (options.status === 204) file.name = 'deleted';
      return {getResponseCode:()=>options.status};
    }
    return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({
      id:file.getId(),name:file.name,ownedByMe:true,parents:['parent'],shared:false,
      trashed:false,mimeType:'text/plain',sha256Checksum:createHash('sha256').update(file.text).digest('hex'),
      ...options.meta
    })};
  };
  return {...env,sys,removed,options};
}

for (const name of ['emails.json','download_history.json','status_queue.json']) {
  test('rotation preserves legacy and skips unchanged snapshots: '+name, () => {
    const {reports, ctx,sys,removed} = rotation();
    const data = n => name==='emails.json' ? {n} : [n];
    const original = sys.createFile(name,JSON.stringify(data(1)));
    ctx.podkiReadStateFile(sys,name,null,()=>true);
    original.getBlob = () => { throw Error('unexpected reread'); };
    const save = n => ctx.podkiWriteStateFile(sys,name,data(n));
    save(1);
    assert.equal(sys.files.length,1);
    save('עברית');
    assert.equal(original.text,JSON.stringify(data(1)));
    assert.equal(removed.length,0);
    const prior = sys.getFilesByName(name).next();
    save(3);
    assert.deepEqual(removed,[prior.getId()]);
    assert.equal(sys.getFilesByName(name).next().text,JSON.stringify(data(3)));
  });
}

test('403 keeps current readable, retries cleanup on next save even when unchanged',()=>{
  const {reports, ctx,sys,removed,options} = rotation();
  ctx.saveEmailsData(sys,{n:1});
  options.status=403;
  ctx.saveEmailsData(sys,{n:2});
  assert.equal(ctx.loadEmailsData(sys).n,2);
  assert.equal(sys.files.filter(f=>f.name==='emails.json').length,2);
  options.status=204;
  ctx.saveEmailsData(sys,{n:2});
  assert.equal(removed.length,2);
  assert.equal(removed[0],removed[1]);
  assert.equal(sys.files.filter(f=>f.name==='emails.json').length,1);
});

test('changed, moved, shared, trashed and foreign generations never receive DELETE',()=>{
  for (const meta of [{parents:['other']},{shared:true},{trashed:true},{ownedByMe:false},
      {mimeType:'application/vnd.google-apps.folder'},{name:'podcasts.txt'},{}]) {
    const {reports, ctx,sys,removed,options}=rotation();
    ctx.saveEmailsData(sys,{n:1});
    options.meta=meta;
    if (!Object.keys(meta).length) sys.files[0].text='{"edited":true}';
    ctx.saveEmailsData(sys,{n:2});
    assert.deepEqual(removed,[]);
  }
});

test('partial staging and failed publication preserve previous state',()=>{
  for (const failure of ['size','rename']) {
    const {reports, ctx,sys,removed}=rotation();
    ctx.saveEmailsData(sys,{n:1});
    const create=sys.createFile;
    sys.createFile=(name,text)=>{
      const f=create(name,text);
      if (failure==='size') f.getSize=()=>0;
      else f.setName=()=>{throw Error('permission denied');};
      return f;
    };
    assert.throws(()=>ctx.saveEmailsData(sys,{n:2}));
    assert.equal(ctx.loadEmailsData(sys).n,1);
    assert.deepEqual(removed,[]);
  }
});

test('publication interrupted before receipt: choose newest valid state, never delete unknown ID',()=>{
  const {reports, ctx,sys,removed}=rotation();
  ctx.saveEmailsData(sys,{n:1});
  ctx.podkiUserProperties().setProperty=()=>{throw Error('stopped');};
  assert.throws(()=>ctx.saveEmailsData(sys,{n:2}));
  assert.equal(ctx.loadEmailsData(sys).n,2);
  sys.createFile('emails.json','{');
  assert.equal(ctx.loadEmailsData(sys).n,2);
  assert.deepEqual(removed,[]);
});

test('ambiguous create response reuses stage and permanent API denial bounds copies',()=>{
  const {reports, ctx,sys,options}=rotation();
  const make=sys.createFile;
  let lost=true;
  sys.createFile=(name,text)=>{
    const f=make(name,text);
    if (lost) {lost=false;throw Error('שגיאת שירות: Drive');}
    return f;
  };
  options.status=403;
  for(let n=1;n<=5;n++) {
    ctx._podkiSnapshots={};
    if(n>1) assert.equal(ctx.loadEmailsData(sys).n,n-1);
    ctx.saveEmailsData(sys,{n});
  }
  assert.equal(sys.files.length,2);
  assert.equal(ctx.loadEmailsData(sys).n,5);
});

test('no cleanup for arbitrary names or the same ID',()=>{
  const {reports, ctx,removed}=rotation(), old={id:'a'}, next={id:'b'};
  assert.equal(ctx.podkiRemovePrevious('parent','podcasts.txt',old,next),false);
  assert.equal(ctx.podkiRemovePrevious('parent','emails.json',old,old),false);
  assert.deepEqual(removed,[]);
});

test('only sustained run failures alert, with a weekly cooldown and reset on success', () => {
  const {ctx,mails} = environment(), sys = mockFolder();
  let now = Date.now();
  ctx.Date = class extends Date { static now() { return now; } };
  const fail = () => { throw Error('Drive unavailable'); };
  for (const op of ['scan_feed','download_audio','search_apple','process_request_search','send_mail']) {
    for(let i=0;i<3;i++) {
      ctx.podkiNotifyFailure(op,Error('failed'));
      now += 3600000;
    }
  }
  function run(work) {
    ctx.runPodcastMain = work;
    ctx.main(sys,{});
    now += 3600000;
  }
  run(fail); run(fail); run(()=>false);
  run(fail); run(fail);
  assert.equal(mails.length,0);
  run(fail);
  assert.equal(mails.length,1);
  run(()=>false); run(fail); run(fail); run(fail);
  assert.equal(mails.length,1);
  now += 8*86400000;
  run(fail); run(fail);
  assert.equal(mails.length,1);
  run(fail);
  assert.equal(mails.length,2);
});

function aiFixture(source=processor) {
  const env=environment({loadProcessor:false}), {ctx,properties}=env, requests=[], messages=[], results=[];
  vm.runInContext(source,ctx);
  const sys=mockFolder(),queue=[];
  ctx._emailsData={subscriptions:{details:{}}};
  ctx._downloadHistory=[];
  ctx.GmailApp={search(query){
    assert.ok(query.startsWith('in:sent to:'+ctx.PODKI_AI_ADDRESS+' '));
    return [{getMessages:()=>messages}];
  }};
  ctx.loadRssList=()=>[];
  ctx.UrlFetchApp.fetch=(url,options)=>{
    assert.match(url,/^https:\/\/generativelanguage\.googleapis\.com\//);
    assert.equal(options.headers['x-goog-api-key'],'test-key');
    requests.push({url,body:JSON.parse(options.payload)});
    const next=results.shift();
    assert.ok(next);
    return {getResponseCode:()=>typeof next==='number'?next:200,getContentText:()=>JSON.stringify({
      candidates:[{content:{role:'model',parts:[next.functionCall?next:{text:JSON.stringify(next)}]}}]
    })};
  };
  function message(body,extra={}) {
    const id=String(messages.length+1), date=new Date(Date.now()-5000+Number(id));
    messages.push({getFrom:()=> 'User <reader@example.test>',getTo:()=>ctx.PODKI_AI_ADDRESS,
      getDate:()=>date,getId:()=>id,isDraft:()=>false,isInTrash:()=>false,getCc:()=>'',getBcc:()=>'',
      getSubject:()=>'',getPlainBody:()=>body,...extra});
  }
  properties.set('GEMINI_API_KEY','test-key');
  properties.set('podki.ai.welcome.v1','sent');
  return {...env,requests,results,message,run:(rss=[])=>ctx.podkiAiMailbox(sys,{},queue,rss,new Date())};
}
const callTool=(name,args={})=>({functionCall:{name,args}});
const finishAI=callTool('finish');
const textAI={subject:'תשובה',blocks:[{type:'TextBlock',text:'מוכן'}]};

test('AI model disabled without key, launch note sent once on beta only',()=>{
  const {ctx,properties,run,mails}=aiFixture();
  properties.delete('GEMINI_API_KEY');
  ctx.ScriptApp.getScriptId=()=> 'personal-id';
  const version=ctx.PODKI_VERSION;
  ctx.PODKI_VERSION='4.1.0';
  run();
  ctx.podkiAnnouncement();
  assert.equal(mails.length,0);
  ctx.PODKI_VERSION=version;
  ctx.podkiAnnouncement();ctx.podkiAnnouncement();
  assert.equal(mails.length,1);
  assert.ok(mails[0].htmlBody.includes("key-setup.gif"));
});
test('only exact dedicated outgoing mail is read, quoted Podki content stays as context',()=>{
  const {ctx,message,requests,results,run,mails}=aiFixture();
  for (const extra of [{getTo:()=>ctx.PODKI_AI_ADDRESS+'.example'},{getTo:()=>ctx.CTRL_SUBSCRIBE},
    {getFrom:()=>'other@example.test'},{getCc:()=>'someone@example.test'},{isDraft:()=>true}]) {
    message('',{...extra,getPlainBody:()=>assert.fail('other body read')});
  }
  message('מה הפרק השני?\n> קטלוג פודקי');
  results.push(finishAI,textAI);
  run();run();
  assert.equal(requests.length,2);
  const input=JSON.parse(requests[0].body.contents[0].parts[0].text);
  assert.equal(input.request,'מה הפרק השני?');
  assert.match(input.quoted,/קטלוג/);
  assert.equal(mails.length,1);
  assert.equal(mails[0].replyTo,ctx.PODKI_AI_ADDRESS);
  assert.match(mails[0].htmlBody,/dir="rtl"/);
});
test('429 after planning writes nothing and retries next run, with no duplicate action',()=>{
  const {ctx,message,requests,results,run,mails}=aiFixture();
  let added=0;
  ctx.searchITunesPodcasts=()=>[{title:'חדשות',rssUrl:'https://example.org/podcast'}];
  ctx.addToPodcastsFile=()=>added++;
  message('תרשום אותי לחדשות');
  const plan=[callTool('search_channels',{query:'חדשות'}),callTool('update_subscription_status',{channelId:'ch_1',status:'save'}),finishAI];
  results.push(...plan,429,...plan,textAI);
  run();
  assert.equal(added,0);assert.equal(requests.length,4);assert.equal(mails.length,0);
  run();run();
  assert.equal(added,1);assert.equal(mails.length,1);
  assert.match(mails[0].body,/שמירה אוטומטית/);
});
test('bulk writes require matching one-time confirmation in the same conversation',()=>{
  const {ctx,message,results,run,mails,requests}=aiFixture();
  let added=0;
  ctx.searchITunesPodcasts=()=>[1,2,3,4].map(n=>({title:'תחנה '+n,rssUrl:'https://example.org/'+n}));
  ctx.addToPodcastsFile=()=>added++;
  message('תרשום אותי לכל הערוצים');
  results.push(callTool('search_channels',{query:'תחנה'}),...[1,2,3,4].map(n=>callTool('update_subscription_status',{channelId:'ch_'+n,status:'save'})),finishAI,textAI);
  run();
  assert.equal(added,0);
  const command=mails[0].body.match(/אישור \d{6}/)[0], extra={getSubject:()=> 'Re: '+mails[0].subject};
  message(command,extra);run();
  assert.equal(added,4);
  message(command,extra);run();
  assert.equal(added,4);assert.equal(requests.length,7);
});
test('fallback model, conversation continuity and expiry',()=>{
  const {ctx,message,results,run,mails,requests}=aiFixture();
  message('חיפוש ראשון');
  results.push(503,finishAI,textAI);
  run();
  assert.match(requests[1].url,/gemini-4-hydrogen/);
  const reply={getSubject:()=> 'Re: '+mails[0].subject};
  message('עוד',reply);results.push(finishAI,textAI);run();
  assert.match(JSON.stringify(requests[3]),/חיפוש ראשון/);
  const p=ctx.podkiUserProperties(), index=ctx.aiIndex(p);
  Object.values(index)[0].time-=8*86400000;
  p.setProperty('podki.ai.index',JSON.stringify(index));
  ctx.aiStore(p);
  assert.equal(Object.keys(ctx.aiIndex(p)).length,0);
});

test('channel and episode tools use local references, dates, feed description and manual queue',()=>{
  const {ctx}=aiFixture();
  const url='https://example.org/rss';
  ctx._emailsData.subscriptions.details[url]={title:'דוגמה'};
  const c={s:{seq:0,refs:{},turns:[]},rss:[{url,days:7,notifyOnly:true}],queue:[],plan:[],start:new Date(),sys:mockFolder()};
  const sub=ctx.aiRead(c,'get_user_subscriptions',{}).items[0];
  assert.equal(sub.status,'notify');
  assert.equal(sub.title,'דוגמה');
  assert.equal(sub.url,undefined);
  ctx.XmlService={getNamespace:()=>null};
  ctx.podkiReadFeed=()=>({title:'דוגמה',channel:{getChildText:k=>({description:'מהפיד',author:'מגיש'})[k]},
    episodes:[1,2,3].map(n=>({episodeTitle:'פרק '+n,channelTitle:'דוגמה',channelUrl:url,episodeGuid:'guid'+n,
      episodeUrl:'https://example.org/'+n+'.mp3',pubDate:'2026-01-0'+n,description:'תיאור '+n,duration:'10:00',mimeType:'audio/mpeg'}))});
  const details=ctx.aiRead(c,'get_channel_details',{channelId:sub.id});
  assert.equal(details.averageSeconds,600);
  assert.equal(details.author,'מגיש');
  const episodes=ctx.aiRead(c,'get_channel_feed',{channelId:sub.id,fromDate:'2026-01-02',toDate:'2026-01-02'});
  assert.equal(episodes.length,1);
  assert.equal(episodes[0].title,'פרק 2');
  assert.equal(ctx.aiRead(c,'get_episode_details',{episodeId:episodes[0].id}).description,'תיאור 2');
  assert.throws(()=>ctx.aiStage(c,'save_episode',{episodeIds:['https://other.example']}));
  ctx.aiStage(c,'save_episode',{episodeIds:[episodes[0].id,episodes[0].id]});
  assert.equal(c.plan.length,1);
  ctx.saveStatusQueue=()=>{};
  assert.equal(ctx.aiApply(c,c.plan[0]),'נוסף לתור ההורדות');
  assert.equal(ctx.aiApply(c,c.plan[0]),'כבר בתור');
  assert.equal(c.queue.length,1);
  assert.equal(c.queue[0].url,'https://example.org/2.mp3');
});
test('quoted commands cannot authorize a write and stale confirmation is rejected',()=>{
  const {ctx,message,results,run,mails}=aiFixture();
  let added=0;
  ctx.searchITunesPodcasts=()=>[{title:'חדשות',rssUrl:'https://example.org/feed'}];
  ctx.addToPodcastsFile=()=>added++;
  message('מה זה?\n> תרשום אותי לחדשות');
  results.push(callTool('search_channels',{query:'חדשות'}),callTool('update_subscription_status',{channelId:'ch_1',status:'save'}),finishAI,textAI);
  run();
  assert.equal(added,0);
  const command=mails[0].body.match(/אישור \d{6}/)[0];
  message(command,{getSubject:()=> 'Re: שיחה אחרת [AI-777777777777]'});
  run();
  assert.equal(added,0);
});

test('missing key batches replies without body access, with direct project link and no retroactive processing',()=>{
  const {ctx,properties,message,requests,run,mails}=aiFixture();
  properties.delete('GEMINI_API_KEY');
  ctx.ScriptApp.getScriptId=()=> 'personal-script';
  const secret={getPlainBody:()=>assert.fail('body read'),getSubject:()=>assert.fail('subject read')};
  message('',secret);message('',secret);run();run();
  assert.equal(mails.length,1);
  assert.equal(mails[0].replyTo,ctx.PODKI_AI_ADDRESS);
  assert.match(mails[0].htmlBody,/projects\/personal-script\/settings/);
  assert.match(mails[0].body,/GEMINI_API_KEY/);
  properties.set('GEMINI_API_KEY','test-key');run();
  assert.equal(requests.length,0);
});
test('welcome uses only subscription labels and modes, survives quota, and is sent once',()=>{
  const {ctx,properties,requests,results,run,mails}=aiFixture();
  properties.delete('podki.ai.welcome.v1');
  const url='https://private.example/feed';
  ctx._emailsData.subscriptions.details[url]={title:'חיות כיס'};
  const rss=[{url,notifyOnly:true}];
  results.push(429,{hello:'כיף לדבר',first:'מצא לי פרק של חיות כיס',second:'מה חדש?'});
  run(rss);assert.equal(mails.length,0);
  run(rss);run(rss);
  assert.equal(requests.length,2);
  assert.match(JSON.stringify(requests[1].body),/חיות כיס/);
  assert.doesNotMatch(JSON.stringify(requests[1].body),/private.example|reader@example|test-key/);
  assert.equal(mails.length,1);
  assert.match(mails[0].body,/כיף לדבר/);
  assert.ok(!mails[0].htmlBody.includes("key-setup.gif"));
  assert.equal(mails[0].replyTo,ctx.PODKI_AI_ADDRESS);
});
test('regular mail uses the dedicated reply address, independent conversations remain separate',()=>{
  const {ctx,message,requests,results,run,mails}=aiFixture();
  ctx.podkiSendEmail({to:'reader@example.test',subject:'weekly',body:'weekly'});
  assert.equal(mails[0].replyTo,ctx.PODKI_AI_ADDRESS);
  for (const [body,id] of [['בקשה ראשונה','one'],['בקשה שנייה','one'],['בקשה שלישית','two']]) {
    message(body,{getThread:()=>({getId:()=>id})});
    results.push(finishAI,textAI);
  }
  run();
  assert.equal(mails.length,4);
  assert.match(JSON.stringify(requests[2].body),/בקשה ראשונה/);
  assert.doesNotMatch(JSON.stringify(requests[4].body),/בקשה ראשונה|בקשה שנייה/);
});

test('help tools read the same Hebrew sections as the published manual, with no arbitrary URLs',()=>{
  const {ctx}=environment();
  const html=readFileSync(join(__dirname,'../help.htm'),'utf8');
  const calls=[];
  ctx.podkiFetch=(_,url)=>{
    calls.push(url);
    return {getResponseCode:()=>200,getContentText:()=>html};
  };
  const topics=ctx.aiRead({},'get_help_topics',{});
  assert.equal(topics.length,(html.match(/<section id=/g)||[]).length);
  assert.ok(topics.every(t=>ctx.aiRead({},'get_help_topic',{topic:t.topic}).content));
  assert.match(ctx.aiRead({},'get_help_topic',{topic:'gemini'}).content,/GEMINI_API_KEY/);
  assert.ok(ctx.aiRead({},'get_help_topic',{topic:'https://example.com'}).error);
  assert.deepEqual(calls,[ctx.PODKI_HELP_URL]);
  assert.ok(ctx.aiDeclarations().some(d=>d.name==='get_help_topic' && d.parameters.required.includes('topic')));
});
test('direct action beside search buttons and Hebrew setup guide with CDN animation',()=>{
  const {ctx,mails}=aiFixture();
  ctx.aiGuide('reader@example.test',false,'guide');
  const html=mails[0].htmlBody;
  for(const label of ['חפש פרק','חפש ערוץ','שלח מייל ישיר לפודקי','הוספת מאפייני סקריפט','שמירת מאפייני סקריפט','להעתיק ולהדביק','לתחתית הדף']) assert.ok(html.includes(label),label);
  assert.ok(html.includes('mailto:'+ctx.PODKI_AI_ADDRESS));
  assert.match(html,/<code[^>]*>GEMINI_API_KEY<\/code>/);
  assert.match(html,/src="https:\/\/cdn\.jsdelivr\.net\/gh\/MOSHHHHHH\/pod@[a-f0-9]{40}\/assets\/podki\/key-setup.gif"/);
  assert.doesNotMatch(html,/test-key|Add script property|Save script properties/);
  assert.match(mails[0].body,/\nGEMINI_API_KEY\n/);
});

test('clean subjects retain separate conversations with identical titles and old replies',()=>{
  const {message,results,run,mails,requests}=aiFixture();
  for(const text of ['ראשונה','שנייה']) {
    message(text);results.push(finishAI,textAI);
  }
  run();
  assert.equal(mails[0].subject,'פודקי | תשובה');
  assert.equal(mails[1].subject,mails[0].subject);
  message('המשך\n\u202bבתאריך יום קודם\n> ציטוט',{getSubject:()=> 'Re: '+mails[0].subject,getBody:()=>mails[0].htmlBody});
  results.push(finishAI,textAI);run();
  const data=JSON.parse(requests[4].body.contents[0].parts[0].text);
  assert.equal(data.history[0].request,'ראשונה');
  assert.equal(data.request,'המשך');
  message('ישן',{getSubject:()=> 'Re: פודקי | מייל קודם [AI-123456abcdef]'});
  results.push(finishAI,textAI);run();
  assert.match(mails[3].htmlBody,/podki-chat-123456abcdef/);
  assert.doesNotMatch(mails[3].subject,/\[AI-/);
});

test('conversation animation is shown once in launch, personal welcome and missing-key guidance',()=>{
  const {ctx,mails,results,properties,run}=aiFixture();
  properties.delete('podki.ai.welcome.v1');
  results.push({hello:'ברוך הבא',first:'דוגמה',second:'עוד דוגמה'});
  run();
  ctx.aiGuide('reader@example.test',false,'missing-demo');
  ctx.aiGuide('reader@example.test',true,'launch-demo');
  assert.equal(mails.length,3);
  for(const mail of mails){
    assert.equal(mail.htmlBody.split('src="'+ctx.PODKI_CHAT_GIF+'"').length,2);
    assert.ok(mail.body.includes(ctx.PODKI_CHAT_GIF));
  }
  assert.ok(!mails[0].htmlBody.includes('key-setup.gif'));
  assert.ok(mails[1].htmlBody.includes('key-setup.gif'));
  assert.ok(mails[2].htmlBody.includes('מעכשיו אפשר לכתוב לי במילים שלך.</p><h3>אחרי חיבור המפתח, כך אפשר לדבר איתי במייל</h3><a href="'+ctx.PODKI_CHAT_GIF+'"><img'));
});

const productionSource=readFileSync(join(__dirname,'../files/podcast_processor_v2.js'),'utf8');
function productionSession(){
  const env=environment({loadProcessor:false});
  vm.runInContext(productionSource,env.ctx);
  env.ctx._emailsData={subscriptions:{details:{}}};
  env.ctx.GmailApp={search:()=>[]};
  return env;
}
test('public release reserves launch, installation and key welcome once across cleanup and key changes',()=>{
  const {ctx,mails,properties}=productionSession();
  assert.equal(ctx.PODKI_VERSION,'4.1.0');
  ctx.podkiAnnouncement();
  ctx.sendMissingRssFileEmail();
  assert.equal(mails.length,2);
  let calls=0;
  ctx.aiGemini=()=>{calls++;return {parts:[{text:JSON.stringify({hello:'שלום',first:'א',second:'ב'})}]}};
  for (const key of ['first','','replacement','replacement']){
    properties.set('GEMINI_API_KEY',key);
    for(const k of properties.keys()) if(k.startsWith('podki.mail.')) properties.set(k,'1');
    ctx.podkiExpireMailReceipts();
    ctx._emailsData.welcomeDeliveryId=key;
    ctx.sendMissingRssFileEmail();
    ctx.podkiAnnouncement();
    ctx.podkiAiMailbox({}, {}, [], [], new Date());
  }
  assert.equal(calls,1);
  assert.equal(mails.length,3);
  assert.equal(new Set(mails.map(m=>m.subject)).size,3);
});
test('existing beta receipts prevent both public messages',()=>{
  const {ctx,mails,properties}=productionSession();
  properties.set('podki.announcement.ai.beta.v1','sent');
  properties.set('podki.ai.welcome.v1','sent');
  properties.set('GEMINI_API_KEY','new-key');
  ctx.aiGemini=()=>assert.fail('duplicate greeting');
  ctx.podkiAnnouncement();
  ctx.podkiAiMailbox({}, {}, [], [], new Date());
  assert.equal(mails.length,0);
});
test('public rejected mail can retry but an ambiguous send is never repeated',()=>{
  const {ctx,mails}=productionSession();
  ctx.MailApp.getRemainingDailyQuota=()=>0;
  assert.throws(()=>ctx.podkiAnnouncement());
  ctx.MailApp.getRemainingDailyQuota=()=>10;
  ctx.MailApp.sendEmail=m=>{mails.push(m);throw Error('timeout')};
  ctx.podkiAnnouncement();ctx.podkiAnnouncement();
  assert.equal(mails.length,1);
});
test('public GS loads the production processor twice and announces once',()=>{
  const {ctx,mails,properties}=environment({loadProcessor:false});
  const sys=mockFolder(), folder={getFoldersByName:()=>iterator([sys]),getUrl:()=>''};
  ctx.DriveApp={getRootFolder:()=>({getFoldersByName:()=>iterator([folder])})};
  ctx.ScriptApp.getProjectTriggers=()=>[{getUniqueId:()=> 'hour'}];
  properties.set('HOURLY_TRIGGER_UID','hour');
  ctx.UrlFetchApp.fetch=url=>{
    assert.ok(url.endsWith('/files/podcast_processor_v2.js'));
    return {getContentText:()=>productionSource+'\nrunPodcastMain=function(){podkiAnnouncement();return false;};'};
  };
  vm.runInContext(readFileSync(join(__dirname,'../files/podcast_v2.gs'),'utf8'),ctx);
  ctx.setUp();ctx.setUp();
  assert.equal(mails.length,1);
  assert.equal(mails[0].subject,'הודעה חשובה מפודקי');
});

for (const [channel,source] of Object.entries({beta:processor,production:productionSource})) {
  test(channel+' AI diagnostics preserve status, source and attempt without mail or credentials',()=>{
    const {ctx,message,run,mails}=aiFixture(source);
    message('private-message');
    const statuses=[429,403];
    ctx.UrlFetchApp.fetch=()=>({getResponseCode:()=>statuses.shift(),getContentText:()=>JSON.stringify({
      error:{message:'test-key private-message reader@example.test',status:'PERMISSION_DENIED',details:[{reason:'API_KEY_INVALID'}]}
    })});
    run();run();
    let payload;
    ctx.UrlFetchApp.fetch=(url,options)=>{
      assert.match(url,/formResponse$/);
      payload=JSON.parse(options.payload['entry.1201872396']);
      return {getResponseCode:()=>200,getContentText:()=>'<div class="vHW8K">'};
    };
    ctx.podkiFlushErrors();
    const [a,b]=payload.errors;
    assert.equal(a.kind,'throttled');
    assert.equal(b.kind,'authentication');
    assert.equal(b.context.reason,'API_KEY_INVALID');
    assert.equal(b.context.httpStatus,403);
    assert.equal(b.context.stage,'planning');
    assert.equal(b.context.retryPlanned,true);
    assert.equal(b.attempt,2);
    assert.match(b.stack,/aiGemini:/);
    assert.doesNotMatch(JSON.stringify([a,b]),/test-key|private-message|reader@/);
    assert.equal(mails.length,0);
  });
  test(channel+' fallback failure records both responses and terminal outcome',()=>{
    const {ctx,message,run,results}=aiFixture(source);
    message('hello');
    for(let i=0;i<3;i++){results.push(500,503);run();}
    const e=ctx.podkiDiagnostic(ctx._podkiErrors[2]);
    assert.equal(e.context.primaryHttpStatus,500);
    assert.equal(e.context.httpStatus,503);
    assert.equal(e.context.model,ctx.PODKI_AI_MODELS[1]);
    assert.equal(e.kind,'temporary');
    assert.equal(e.attempt,3);
    assert.equal(e.outcome,'failed');
    assert.equal(e.context.retryPlanned,false);
  });
  test(channel+' welcome and invalid JSON are classified without leaking payloads',()=>{
    const {ctx,properties,run,message,results}=aiFixture(source);
    properties.delete('podki.ai.welcome.v1');
    results.push(401);run();
    assert.equal(ctx.podkiDiagnostic(ctx._podkiErrors[0]).context.stage,'welcome');
    properties.set('podki.ai.welcome.v1','sent');
    message('hello');
    ctx.UrlFetchApp.fetch=()=>({getResponseCode:()=>200,getContentText:()=>'private-message'});
    run();
    const e=ctx.podkiDiagnostic(ctx._podkiErrors[1]);
    assert.equal(e.context.reason,'INVALID_JSON');
    assert.doesNotMatch(JSON.stringify(e),/private-message/);
  });
}
