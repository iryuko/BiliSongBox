// This transparent browser source has no control session and never claims the player.
const key=location.hash.slice(1);
let socket,context,receiver,retry,failed=false;
const send=value=>{
  if (socket?.readyState===WebSocket.OPEN) socket.send(value);
};
function reset() {
  receiver?.port.postMessage('reset');
  document.body.dataset.signal='silent';
}
function status() {
  if (failed) return send('unsupported');
  if (!receiver) return;
  if (context.state!=='running') {
    reset();
    send('blocked');
  } else send('ready');
}
async function prepare() {
  try {
    context=new AudioContext({sampleRate:48000});
    await context.audioWorklet.addModule('/assets/audio-worklet.js');
    receiver=new AudioWorkletNode(context,'receive-music',{numberOfInputs:0,outputChannelCount:[2]});
    receiver.port.onmessage=({data})=>{
      document.body.dataset.signal=data;
      if(context.state==='running') send(data);
    };
    receiver.connect(context.destination);
    context.onstatechange=status;
    // Some embedded browsers require a click via their Interact command.
    const unlock=()=>context.resume().catch(status);
    document.addEventListener('click',unlock);
    unlock();
  } catch { failed=true; }
  status();
}
function connect(){
  socket=new WebSocket('ws://'+location.host+'/api/v1/broadcast/listen');
  socket.binaryType='arraybuffer';
  socket.onopen=()=>{
    send(key);
    status();
  };
  socket.onmessage=({data})=>{
    if (data==='reset') reset();
    else if (context?.state==='running' && receiver && data.byteLength===16384)
      receiver.port.postMessage(new Float32Array(data),[data]);
  };
  socket.onclose=({code})=>{
    reset();
    if (code!==1008) retry=setTimeout(connect,1600);
  };
}
if (/^[\w-]{43}$/.test(key)) {
  reset();
  connect();
  void prepare();
  window.addEventListener('pagehide',()=>{
    clearTimeout(retry);
    socket.onclose=null;
    socket.close();
    context?.close();
  });
}
