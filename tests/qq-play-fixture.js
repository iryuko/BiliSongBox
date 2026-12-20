// Only the responses from Tencent are fixtures. Keep the library, queue,
// signed-in console, stream endpoint and audio element under test.
export function qqReply(mid='abcdef12345678',seconds=193) {
  const media='003xkpNz1Voy77';
  const filename='C400'+media+'.m4a';
  return {code:0,
    info:{code:0,data:{track_info:{mid,interval:seconds,file:{media_mid:media}}}},
    play:{code:0,data:{sip:['http://aqqmusic.tc.qq.com/'],midurlinfo:[
      {songmid:mid,result:0,filename,purl:filename+'?vkey=only-in-memory'}]}}};
}
