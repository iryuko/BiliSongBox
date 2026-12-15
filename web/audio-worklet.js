// Fixed 48 kHz stereo. Pack 2048 frames per message (~43 ms), no encoding,
// third-party libraries, or second fetch of the song.
const frames=2048;
class SendMusic extends AudioWorkletProcessor {
  constructor(){
    super();
    this.offset=0;
    this.block=new Float32Array(frames*2);
    this.port.onmessage=()=>{this.offset=0;};
  }
  process(inputs) {
    const [left,right=left]=inputs[0];
    if (!left) return true;
    for (let i=0;i<left.length;i++) {
      this.block[this.offset]=left[i];
      this.block[frames+this.offset]=right[i];
      if (++this.offset===frames) {
        this.port.postMessage(this.block,[this.block.buffer]);
        this.block=new Float32Array(frames*2);
        this.offset=0;
      }
    }
    return true;
  }
}
class ReceiveMusic extends AudioWorkletProcessor {
  constructor(){
    super();
    this.blocks=[];
    this.offset=0;
    this.buffering=true;
    this.signal=false;
    this.quiet=0;
    this.port.onmessage=({data})=>{
      if (data==='reset') {
        this.blocks.length=0;
        this.offset=0;
        this.buffering=true;
        this.report(false);
        return;
      }
      // At most a quarter second, including the currently playing block.
      if (this.blocks.length>=6) {
        this.blocks.splice(0,4);
        this.offset=0;
      }
      this.blocks.push(data);
    };
  }
  report(signal){
    if (this.signal===signal) return;
    this.signal=signal;
    this.port.postMessage(signal?'signal':'silent');
  }
  process(_inputs,outputs) {
    const [left,right]=outputs[0];
    if (this.blocks.length>=2) this.buffering=false;
    let peak=0;
    for(let i=0;i<left.length && !this.buffering;i++){
      const block=this.blocks[0];
      left[i]=block[this.offset];
      right[i]=block[frames+this.offset];
      peak=Math.max(peak,Math.abs(left[i]),Math.abs(right[i]));
      if (++this.offset===frames) {
        this.blocks.shift();
        this.offset=0;
        if (!this.blocks.length) this.buffering=true;
      }
    }
    if(peak>.0001) {
      this.quiet=0;
      this.report(true);
    } else if ((this.quiet+=left.length)>sampleRate*.18) this.report(false);
    return true;
  }
}
registerProcessor('send-music',SendMusic);
registerProcessor('receive-music',ReceiveMusic);
