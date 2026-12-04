// Run in a separate process with an EMPTY scratch INKLING_DATA_DIR, never production data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(process.env.AUDIT_SOURCE_ROOT || '.');
const scratch = path.resolve(process.env.AUDIT_SCRATCH || '/not-configured');
assert.equal(path.resolve(process.env.INKLING_DATA_DIR || ''),scratch);
assert(scratch.includes('audit-probe-'));
assert.deepEqual(JSON.parse(fs.readFileSync(path.join(scratch,'users.json'),'utf8')).users.map((u)=>u.id),['audit']);
const load = (file) => import(pathToFileURL(path.join(root,'src',file)).href);
const replies = await load('tool-replies.ts');
const dates = await load('dates.ts');
const watches = await load('watches.ts');
const links = await load('link-workflow.ts');
const audio = await load('article-audio.ts');
const vault = await load('vault.ts');
const store = await load('store.ts');
const browse = await load('browse.ts');
const reminders = await load('reminders.ts');
const result=[];
const record=(probe,passes)=>result.push({probe,result:passes?'pass':'fail'});
const declaration='declaration:default_api:article_voice_walkthrough{focus:,url:https://example.com/article}';
record('protocol_output',!replies.cleanToolReply(declaration).includes('declaration:default_api:')
  && replies.cleanToolReply('*(reacted ❤️)*') === '' && replies.stripToolStatusNotes('hello\n_(reacted ❤️)_') === 'hello'
  && replies.stripToolStatusNotes('(added an event, event fixture-id)').includes('fixture-id')
  && replies.cleanToolReply('*(added an event, event fixture-id)*') === '');
record('email_outcome',!!replies.unsupportedActionClaim('Drafted and sent.',[{name:'send_email',output:'The draft was shown; nothing was sent.'}])
  && !!replies.unsupportedActionClaim('person@example.com is correct, the company uses that format.', [])
  && !!replies.unsupportedActionClaim('Yes, person@example.com.', [], 'Please verify this email address')
  && !!replies.unsupportedActionClaim('person@example.com is correct.', [{name:'open_link',output:'Page content from https://example.com/contact:\n\notherperson@example.com'}])
  && !replies.unsupportedActionClaim('Sent email to person@example.com.', [{name:'confirm_send',output:'Sent email.'}], 'confirm this invite to person@example.com')
  && !replies.unsupportedActionClaim('person@example.com is correct.', [{name:'open_link',output:'Page content from https://example.com/contact:\n\nperson@example.com'}]));
record('offer_followup',audio.articleOfferYes('yes. also answer if this can train small llms'));
dates.handleDate('date_add',{what:'Example',date:'05-01',remind_days_before:0},'audit','2026-01-01');
record('date_zero',vault.readSealedJson(store.chatFile('audit','dates.json'),[])[0].remindDaysBefore===0);
const invalid=dates.handleDate('date_add',{what:'Invalid example',date:'13-40',remind_days_before:3},'audit','2026-01-01');
record('date_invalid',!invalid.startsWith('Saved.'));
const beforeRemoval=vault.readSealedJson(store.chatFile('audit','dates.json'),[]).length;
dates.handleDate('date_remove',{what:''},'audit','2026-01-01');
record('date_empty_remove',vault.readSealedJson(store.chatFile('audit','dates.json'),[]).length===beforeRemoval&&beforeRemoval>0);
watches.handleWatch('watch_add',{what:'Public fixture',every:'3h'},'audit','audit');
const first=watches.takeDueWatches('audit');
record('watch_completion',first.length===1&&watches.takeDueWatches('audit').length===1);
links.configureLinkWorkflow('audit','audit',false,{action:'set',senders:'self',list:'links',language:'English',words:50},'enable automatically summarize links');
assert(links.reserveLink('audit','audit','synthetic-message'));
const dependencies={
 read:async()=>`Page content from https://example.com/article (written by someone else):\n\n${'Public synthetic content. '.repeat(20)}`,
 summarize:async()=>'A public synthetic summary.'
};
const prepared=await links.runLinkWorkflow('audit','audit','synthetic-message','https://example.com/article',undefined,dependencies);
assert(prepared?.includes('A public synthetic summary.'));
const retry=await links.runLinkWorkflow('audit','audit','synthetic-message','https://example.com/article',undefined,dependencies);
assert(links.reserveLink('audit','audit','video-message'));
let videoSummaryCalls=0;
const video=await links.runLinkWorkflow('audit','audit','video-message','https://youtube.com/playlist?list=synthetic',undefined,{
  read:dependencies.read,summarize:async()=>{videoSummaryCalls++;return 'Invented video summary';}
});
const page=browse.readablePage('<title>Example article</title><nav>Press Copyright Advertising</nav><main><p>A concrete article about reliable software.</p></main><footer>Privacy Terms</footer>','https://example.com/article');
record('link_delivery',typeof retry==='string'&&retry.includes('A public synthetic summary.')
  && video?.includes('transcript') && video.includes('Saved the link') && videoSummaryCalls===0
  && page.includes('reliable software') && !page.includes('Copyright') && !page.includes('Privacy Terms'));
const cancelled=[{name:'cancel_reminder',output:'Cancelled: Synthetic reminder'}];
record('reminder_evidence',!!replies.unsupportedActionClaim("I'll remind you tomorrow",[{name:'list_reminders',output:'No reminders set here.'}])
  && !!replies.unsupportedActionClaim('kar diya band subha wala reminder', [])
  && !!replies.unsupportedActionClaim('band kar diya', [], 'stop the reminder')
  && !replies.unsupportedActionClaim('kar diya band subha wala reminder', cancelled)
  && !!replies.unsupportedActionClaim('Reminder cancelled.',[{name:'cancel_reminder',output:'No reminder with id missing here.'}])
  && reminders.nextDue({due:'2026-11-29T03:30:00Z',repeat:'daily',timeZone:'Asia/Kolkata'},Date.parse('2026-12-04T10:00:00Z'))==='2026-12-05T03:30:00.000Z');
// Approval safety and restart durability, with a fake draft and no sending API.
const drafts = await load('drafts.ts');
record('email_conditional_approval',!drafts.mailApproval('yes, but change the subject'));
record('draft_expiry',drafts.draftExpired({createdAt:Date.now()-31*60000}));
drafts.drafts.set('audit',{kind:'email',to:'reader@example.com',name:'Reader',text:'Synthetic draft only.',createdAt:Date.now()});
const {execFile}=await import('node:child_process');
const recovered=(await new Promise((resolve,reject)=>execFile(process.execPath,['--import',path.join(root,'node_modules/tsx/dist/loader.mjs'),'--input-type=module','-e',
  `const {drafts}=await import(${JSON.stringify(pathToFileURL(path.join(root,'src/drafts.ts')).href)});process.stdout.write(drafts.has('audit')?'yes':'no');`],{cwd:scratch,env:process.env,timeout:15000,encoding:'utf8'},(error,stdout)=>error?reject(error):resolve(stdout)))).trim();
drafts.drafts.delete('audit');
const afterDelete=(await new Promise((resolve,reject)=>execFile(process.execPath,['--import',path.join(root,'node_modules/tsx/dist/loader.mjs'),'--input-type=module','-e',
  `const {drafts}=await import(${JSON.stringify(pathToFileURL(path.join(root,'src/drafts.ts')).href)});process.stdout.write(drafts.has('audit')?'yes':'no');`],{cwd:scratch,env:process.env,timeout:15000,encoding:'utf8'},(error,stdout)=>error?reject(error):resolve(stdout)))).trim();
drafts.drafts.set('audit',{kind:'email',to:'reader@example.com',name:'Reader',text:'Expired synthetic draft.',createdAt:Date.now()-31*60000});
record('draft_restart',recovered==='yes'&&afterDelete==='no'&&!drafts.drafts.has('audit')
  && !fs.readFileSync(path.join(scratch,'drafts.sealed'),'utf8').includes('Expired synthetic draft.'));
// One fixed marker, consumed by the wrapper. Imported code may write synthetic logger events.
console.log('AUDIT_PROBES='+JSON.stringify(result));
