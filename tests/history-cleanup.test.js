import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { QueueEngine } from '../src/core/queue.js';
import { seedSong } from '../src/music/roam.js';

const event = id => ({id:String(id),roomId:'101',userId:'viewer-'+id,text:'点歌 曲目'+id});
function fixture(t) {
  const dir=mkdtempSync(path.join(tmpdir(),'songbox-cleanup-'));
  const dbPath=path.join(dir,'queue.sqlite');
  let clock=1_800_000_000_000, q;
  const open=()=>q=new QueueEngine({dbPath,now:()=>clock,providers:[{id:'netease'}]});
  t.after(async()=>{await q?.close();rmSync(dir,{recursive:true,force:true});});
  return {open,advance:ms=>{clock+=ms;}};
}
function finish(q,id,status='done',extra={}) {
  const seq=q.accept(event(id)).seq;
  assert.ok(seq);
  assert.ok(q.setRow(seq,{status,track:{id:String(id),title:'曲目'+id,artist:'歌手',roamSource:'热门'},...extra}));
  return seq;
}
const count=(q,table)=>q.store.db.prepare('SELECT count(*) AS n FROM '+table).get().n;
const traces=(q,id)=>q.store.db.prepare('SELECT count(*) AS n FROM trace WHERE requestId=?').get(id).n;

test('第 100 首真实结束触发，重启和保留的 30 条不提前触发下一轮', async t=>{
  const {open}=fixture(t);
  let q=open();
  const first=finish(q,1);
  const removedId=q.row(first).requestId;
  for(let i=2;i<=99;i++)finish(q,i);
  for(const status of ['skipped','cancelled','failed']) finish(q,status,status);
  assert.ok(q.row(first));
  await q.close();
  q=open();
  assert.ok(q.row(first));
  const seq=q.accept(event(100)).seq;
  q.setRow(seq,{status:'playing',track:{id:'100',title:'曲目100'},attemptId:'current'});
  const playing=q.row(seq);
  const player={snapshot:async()=>({state:'ended',trackId:'100',attemptId:'current',positionMs:12345})};
  await q.observe(playing,player);
  assert.equal(q.row(first),null);
  assert.equal(traces(q,removedId),0);
  assert.equal(count(q,'requests'),30);
  assert.equal(q.recent()[0].status,'done');
  assert.equal(q.recent().at(-1).seq,seq-29);
  assert.ok(traces(q,playing.requestId)>0);
  assert.equal(q.accept(event(1)).duplicate,true);
  await q.observe(playing,player);
  await q.close();
  q=open();
  for(let i=101;i<=199;i++)finish(q,i);
  assert.ok(q.row(seq));
  assert.equal(count(q,'requests'),129);
  finish(q,200);
  assert.equal(q.row(seq),null);
  assert.equal(count(q,'requests'),30);
});

test('清理不动在播、待选、待播、设置、调序、断点、近期去重、礼物资格和礼物回执',async t=>{
  const {open,advance}=fixture(t);
  const q=open();
  q.setSettings({roomId:'101',perUserLimit:5});
  const cursor={key:'live',offset:900};
  const active=q.accept(event('active'),cursor).seq;
  const choice=q.accept(event('choice')).seq;
  const waiting=q.accept(event('waiting')).seq;
  const move={direction:'up',expectedNeighborSeq:choice,requestId:'shuffle'};
  q.move(waiting,move);
  q.setRow(active,{status:'playing',track:{id:'active'},attemptId:'live'});
  q.setRow(choice,{status:'choice',candidates:[{id:'choice'}]});
  const before=q.rows();
  q.receiveOfficial({type:'verified',roomId:'101',anchorId:'host'});
  q.receiveOfficial({type:'gift',roomId:'101',data:{
    room_id:101,open_id:'fan',msg_id:'gift1',uname:'观众',gift_name:'礼物',paid:true,
    price:100,r_price:100,gift_num:3,timestamp:Math.floor(q.now()/1000),anchor_info:{open_id:'host'},
  }});
  assert.equal(q.gifts.view().accounts[0].credited,300);
  const gifts=count(q,'gift_ledger');
  finish(q,'old');
  advance(31*86400000);
  for(let i=2;i<=100;i++)finish(q,i);
  assert.equal(count(q,'requests'),33);
  assert.deepEqual(q.rows(),before);
  assert.deepEqual(q.checkpoint(cursor.key),cursor);
  assert.equal(q.settings.perUserLimit,5);
  assert.deepEqual(q.move(waiting,move),{seq:waiting,direction:'up'});
  assert.equal(q.accept(event('active')).duplicate,true);
  assert.equal(q.accept(event(2)).duplicate,true);
  assert.equal(count(q,'seen'),102);
  assert.equal(q.gifts.view().accounts[0].credited,300);
  assert.equal(count(q,'gift_ledger'),gifts);
  q.setSettings({giftMode:'lifetime',giftPrice:300});
  assert.equal(q.gifts.view().unlockedCount,1);
});

test('漫游只留最近 200 首及必要字段，连续跳过不挤掉普通歌单的避重历史', async t=>{
  const {open}=fixture(t);
  let q=open();
  for(let i=1;i<=300;i++)finish(q,i,'done',{
    track:{id:String(i),title:'曲目'+i,artist:'歌手',roamSource:'热门',url:'不要归档'},
    searchPlan:i>210?{random:{source:'roam'}}:null,
  });
  await q.close();
  q=open();
  const roam=q.randomHistory({source:'roam'});
  assert.equal(roam.length,200);
  assert.equal(roam[0].track.id,'300');
  assert.equal(roam.at(-1).track.id,'101');
  assert.equal(seedSong(roam),'210');
  assert.equal(roam.at(-1).track.url,undefined);
  assert.equal(roam.at(-1).track.roamSource,'热门');
  for(let i=301;i<400;i++)finish(q,i);
  for(let i=400;i<615;i++)finish(q,i,'skipped',{positionMs:0});
  finish(q,615);
  assert.equal(count(q,'requests'),30);
  assert.equal(q.randomHistory({source:'roam'}).at(-1).track.id,'416');
  const playlist=q.randomHistory({source:'playlist',recent:30});
  assert.equal(playlist.length,30);
  assert.equal(playlist[1].track.id,'399');
  assert.equal(playlist.at(-1).track.id,'371');
});

test('旧库已积压 100 首，启动时清理并按播放时间保留随机历史，排号不回绕',async t=>{
  const {open}=fixture(t);
  let q=open();
  for(let i=1;i<=105;i++) finish(q,i,'ready',{attemptAt:i===1?q.now()+1000:q.now()});
  q.store.db.exec("UPDATE requests SET status='done'");
  await q.close();
  q=open();
  assert.equal(count(q,'requests'),30);
  assert.equal(q.randomHistory({source:'roam'})[0].track.id,'1');
  assert.equal(q.accept(event('next')).seq,106);
});

test('清理中途失败能整批回滚，已播完状态不回退，重启后补清',async t=>{
  const {open}=fixture(t);
  let q=open();
  const first=finish(q,1);
  const id=q.row(first).requestId;
  for(let i=2;i<100;i++)finish(q,i);
  q.store.db.exec("CREATE TEMP TRIGGER full_disk BEFORE DELETE ON requests BEGIN SELECT RAISE(ABORT,'disk full'); END");
  const seq=finish(q,100);
  assert.equal(q.row(seq).status,'done');
  assert.equal(count(q,'requests'),100);
  assert.ok(traces(q,id)>0);
  assert.equal(q.randomHistory({source:'roam'}).length,100);
  await q.close();
  q=open();
  assert.equal(count(q,'requests'),30);
  assert.equal(q.randomHistory({source:'roam'}).length,100);
});
