import { element } from './view.js';

export const sourceNames = {browser:'直播间网页',logtail:'弹幕日志',openlive:'开放平台'};
const labels = {unpaired:'未配对',unconfigured:'未配置','waiting-page':'等待打开房间','page-connected':'等待弹幕列表',
  'waiting-log':'等待新弹幕',
  listening:'正在监听',receiving:'上一条已入队',standby:'备用监听',disconnected:'页面已断开',
  connecting:'连接中',connected:'正在监听',reconnecting:'重连中',stopped:'已停止',degraded:'接收异常',error:'连接失败'};
export function statusOf(channel) {return labels[channel?.status] || channel?.status || '未配置';}
function time(at) { return new Date(at).toLocaleTimeString('zh-CN',{hour12:false}); }
export function badge(node, channel) {
  if (channel?.lastOrder?.accepted === false) {
    node.className='tag caution';
    node.textContent='上一条未新增';
    return;
  }
  const ok = ['connected','listening','receiving','standby'].includes(channel?.status);
  node.className = 'tag ' + (ok ? 'good' : ['degraded','error','disconnected'].includes(channel?.status) ? 'caution':'');
  node.textContent = statusOf(channel);
}
export function renderSource(container, channels) {
  container.replaceChildren(...Object.entries(channels).map(([mode,channel]) => {
    const box=element('div','capability');
    const head=element('div','source-line');
    const tag=element('span');
    badge(tag,channel);
    head.append(element('strong','',sourceNames[mode]),tag);
    box.append(head);
    if (channel?.detail) box.append(element('p','muted',channel.detail));
    return box;
  }));
}
export function diagnostics(container, channel, mode, onAction) {
  container.replaceChildren();
  if (!channel || channel.status === 'unconfigured') return;
  const list=element('dl','data-list');
  function field(label,value) { list.append(element('dt','',label),element('dd','',value)); }
  if (channel.roomId) field('房间',channel.roomId);
  if (mode==='logtail') {
    if (channel.committedOffset!=null) field('已读位置',channel.committedOffset+' 字节');
    if (channel.parseErrors) field('无法解析的记录',channel.parseErrors);
  } else {
    for (const [key,label] of [['authenticatedAt','长连接鉴权'],['lastWsAckAt','长连接心跳回复'],['lastProjectAckAt','项目心跳回复']])
      field(label,channel[key]?time(channel[key]):'等待回复');
  }
  field('最近普通弹幕',channel.lastEventAt ? time(channel.lastEventAt) : '尚未收到');
  if (channel.lastGapAt) field('最近中断',time(channel.lastGapAt)+' '+(channel.lastGapReason||''));
  container.append(list);
  const group=element('div','button-row wrap diagnostic-actions');
  for (const [label,action] of [['测试接收','probes'],['重新连接','reconnect']]) {
    const b=element('button','button small outline',label);
    b.type='button'; b.onclick=()=>onAction(b,action,mode);
    group.append(b);
  }
  container.append(group);
  if (channel.probe) {
    const p=channel.probe;
    const value=p.status==='verified'?'已收到测试短语':p.status==='expired'?'测试已超时':'在该房间发送「'+p.phrase+'」';
    container.append(element('p','probe-result',value));
  }
}
