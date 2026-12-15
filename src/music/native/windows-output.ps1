param([ValidateSet('netease','qqmusic')][string]$Provider)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

# A one-shot, read-only Core Audio query. It runs separately from transport
# commands so a slow audio driver or compiler cannot cancel a play command.
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public class SongBoxAudio {
  // Unused vtable slots are declared solely to retain the Windows SDK order.
  [ComImport,Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class Enumerator {}
  [ComImport,Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Devices { void EnumAudioEndpoints(int flow, uint mask, out Collection devices); }
  [ComImport,Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Collection { void Count(out uint n); void Item(uint index, out Device device); }
  [ComImport,Guid("D666063F-1587-4E43-81F1-B948E807363F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Device {
    void Activate(ref Guid iid, uint context, IntPtr args, [MarshalAs(UnmanagedType.IUnknown)]out object result);
    void OpenPropertyStore(int access, out Properties store);
  }
  [StructLayout(LayoutKind.Sequential)] struct Key { public Guid fmtid; public uint id; }
  [StructLayout(LayoutKind.Explicit,Size=24)] struct Value {
    [FieldOffset(0)] public ushort type;
    [FieldOffset(8)] public IntPtr data;
  }
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref Value val);
  [ComImport,Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Properties { void Count(); void GetAt(); void GetValue(ref Key key,out Value val); }
  [ComImport,Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Manager { void Control(); void Volume(); void GetSessionEnumerator(out Sessions sessions); }
  [ComImport,Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Sessions { void Count(out int count); void GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)]out object control); }
  [ComImport,Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Control {
    void State(out int state); void Name(); void SetName(); void Icon(); void SetIcon();
    void Group(); void SetGroup(); void Register(); void Unregister();
    void Id(); void InstanceId(); void GetProcessId(out uint pid);
  }
  [ComImport,Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Volume {
    void SetVolume(); void GetVolume(out float volume); void SetMute(); void GetMute(out int mute);
  }
  [ComImport,Guid("5CDF2C82-841E-4546-9722-0CF74078229A"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Endpoint {
    void Register(); void Unregister(); void Count(); void SetDb(); void SetScalar(); void GetDb();
    void GetScalar(out float volume); void SetChannelDb(); void SetChannelScalar();
    void GetChannelDb(); void GetChannelScalar(); void SetMute(); void GetMute(out int mute);
  }
  [ComImport,Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Meter { void Peak(out float peak); }

  static T Get<T>(Device d) {
    object o; Guid id = typeof(T).GUID;
    d.Activate(ref id,23,IntPtr.Zero,out o);
    return (T)o;
  }
  static string Name(Device d) {
    Properties props; d.OpenPropertyStore(0,out props);
    Key key = new Key {fmtid=new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"),id=14};
    Value v; props.GetValue(ref key,out v);
    try {return v.type==31 ? Marshal.PtrToStringUni(v.data) : "?";}
    finally {PropVariantClear(ref v);}
  }
  public static bool Matches(string provider,string process) {
    string name=process.ToLowerInvariant();
    return provider=="netease" ? name=="cloudmusic" || name=="cloudmusic_helper"
      : provider=="qqmusic" && (name=="qqmusic" || name=="qqmusichelper");
  }
  public class Row {
    public string device;
    public bool active,muted,deviceMuted;
    public int appVolume,deviceVolume;
    public float? peak;
    internal object session;
  }
  public static Row[] Read(string provider) {
    List<Row> rows=new List<Row>();
    Collection devices; ((Devices)new Enumerator()).EnumAudioEndpoints(0,1,out devices);
    uint count; devices.Count(out count);
    int inspected=0;
    for(uint i=0;i<count;i++) {
      try {
        Device device; devices.Item(i,out device);
        Sessions list; Get<Manager>(device).GetSessionEnumerator(out list);
        int n; list.Count(out n); inspected++;
        for(int j=0;j<n;j++) {
          try {
            object session; list.GetSession(j,out session);
            Control control=(Control)session;
            int state; control.State(out state); if(state==2) continue;
            uint pid; control.GetProcessId(out pid); if(pid==0) continue;
            using(Process proc=Process.GetProcessById((int)pid))
              if(!Matches(provider,proc.ProcessName)) continue;
            Volume volume=(Volume)session; Endpoint master=Get<Endpoint>(device);
            float app,system; int mute,masterMute;
            volume.GetVolume(out app); volume.GetMute(out mute);
            master.GetScalar(out system); master.GetMute(out masterMute);
            rows.Add(new Row {device=Name(device),active=state==1,muted=mute!=0,deviceMuted=masterMute!=0,
              appVolume=(int)Math.Round(app*100),deviceVolume=(int)Math.Round(system*100),session=session});
          } catch(ArgumentException) {} catch(InvalidOperationException) {}
        }
      } catch(COMException) {}
    }
    if(count>0 && inspected==0) throw new InvalidOperationException();
    for(int sample=0;sample<10 && rows.Count>0;sample++) {
      foreach(Row row in rows) {
        Meter meter=row.session as Meter;
        if(meter==null) continue;
        try {float level; meter.Peak(out level); row.peak=Math.Max(row.peak??0f,level);}
        catch(COMException) {}
      }
      Thread.Sleep(40);
    }
    return rows.ToArray();
  }
}
'@
if ($MyInvocation.InvocationName -eq '.') { return }
ConvertTo-Json -InputObject @([SongBoxAudio]::Read($Provider)) -Depth 3 -Compress
