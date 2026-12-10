// WinPlay Windows platform bridge. Bluetooth APIs: Microsoft Winsock AF_BTH.
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
using System.Collections.Generic;
using System.Web.Script.Serialization;
class Platform {
 [StructLayout(LayoutKind.Sequential, Pack=1)] struct BthAddress {public ushort family;public ulong address;public Guid service;public uint port;}
 [StructLayout(LayoutKind.Sequential)] struct RadioParams {public uint size;}
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct RadioInfo {public uint size;public ulong address;[MarshalAs(UnmanagedType.ByValTStr,SizeConst=248)]public string name;public uint deviceClass;public ushort subversion;public ushort manufacturer;}
 [StructLayout(LayoutKind.Sequential)] struct SearchParams {public uint size;public int authenticated,remembered,unknown,connected,inquiry;public byte timeout;public IntPtr radio;}
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct DeviceInfo {public uint size;public ulong address;public uint deviceClass;public int connected,remembered,authenticated;[MarshalAs(UnmanagedType.ByValArray,SizeConst=16)]public byte[] seen;[MarshalAs(UnmanagedType.ByValArray,SizeConst=16)]public byte[] used;[MarshalAs(UnmanagedType.ByValTStr,SizeConst=248)]public string name;}
 [DllImport("ws2_32.dll")]static extern int WSAStartup(ushort version,byte[] data);
 [DllImport("ws2_32.dll")]static extern int WSACleanup();
 [DllImport("ws2_32.dll")]static extern IntPtr socket(int family,int type,int protocol);
 [DllImport("ws2_32.dll")]static extern int connect(IntPtr s,ref BthAddress a,int length);
 [DllImport("ws2_32.dll")]static extern int recv(IntPtr s,byte[] b,int count,int flags);
 [DllImport("ws2_32.dll")]static extern int send(IntPtr s,byte[] b,int count,int flags);
 [DllImport("ws2_32.dll")]static extern int closesocket(IntPtr s);
 [DllImport("ws2_32.dll")]static extern int WSAGetLastError();
 [DllImport("bthprops.cpl")]static extern IntPtr BluetoothFindFirstRadio(ref RadioParams p,out IntPtr radio);
 [DllImport("bthprops.cpl")]static extern bool BluetoothFindRadioClose(IntPtr find);
 [DllImport("bthprops.cpl")]static extern uint BluetoothGetRadioInfo(IntPtr radio,ref RadioInfo info);
 [DllImport("bthprops.cpl")]static extern IntPtr BluetoothFindFirstDevice(ref SearchParams p,ref DeviceInfo info);
 [DllImport("bthprops.cpl")]static extern bool BluetoothFindNextDevice(IntPtr find,ref DeviceInfo info);
 [DllImport("bthprops.cpl")]static extern bool BluetoothFindDeviceClose(IntPtr find);
 [DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr h);

 static string Mac(ulong a){var items=new List<string>();for(int i=5;i>=0;i--)items.Add(((a>>(8*i))&255).ToString("X2"));return string.Join(":",items.ToArray());}
 static void List(){var p=new RadioParams{size=(uint)Marshal.SizeOf(typeof(RadioParams))};IntPtr radio;var handle=BluetoothFindFirstRadio(ref p,out radio);if(handle==IntPtr.Zero)throw new Exception("Windows未检测到可用蓝牙适配器");try{
  var info=new RadioInfo{size=(uint)Marshal.SizeOf(typeof(RadioInfo))};if(BluetoothGetRadioInfo(radio,ref info)!=0)throw new Exception("无法读取蓝牙适配器");
  var search=new SearchParams{size=(uint)Marshal.SizeOf(typeof(SearchParams)),authenticated=1,remembered=1,connected=1,radio=radio};
  var device=new DeviceInfo{size=(uint)Marshal.SizeOf(typeof(DeviceInfo))};var items=new List<object>();var find=BluetoothFindFirstDevice(ref search,ref device);
  if(find!=IntPtr.Zero){try{do{items.Add(new{name=device.name,address=Mac(device.address)});device.size=(uint)Marshal.SizeOf(typeof(DeviceInfo));}while(BluetoothFindNextDevice(find,ref device));}finally{BluetoothFindDeviceClose(find);}}
  Console.Write(new JavaScriptSerializer().Serialize(new{adapter=Mac(info.address),devices=items}));
 }finally{BluetoothFindRadioClose(handle);CloseHandle(radio);}}
 static void Bluetooth(string mac){if(WSAStartup(0x202,new byte[512])!=0)throw new Exception("Winsock初始化失败");var s=new IntPtr(-1);int socketClosed=0;string transmitError=null;Action close=delegate{if(s!=new IntPtr(-1)&&Interlocked.Exchange(ref socketClosed,1)==0)closesocket(s);};try{
  s=socket(32,1,3);if(s==new IntPtr(-1))throw new Exception("无法创建RFCOMM套接字，Windows错误码="+WSAGetLastError());
  var a=new BthAddress{family=32,address=Convert.ToUInt64(mac.Replace(":",""),16),service=new Guid("00000000-deca-fade-deca-deafdecacafe"),port=0};
  if(connect(s,ref a,Marshal.SizeOf(typeof(BthAddress)))!=0){var error=WSAGetLastError();throw new Exception("RFCOMM/SDP连接失败，Windows错误码="+error+(error==10060?"。所选设备未回应CarPlay蓝牙服务；请确认选择的是iPhone（设备名可能已被修改），解锁手机并确认Windows蓝牙配对。若仍失败，请删除两端旧配对后重新配对。":""));}
  var input=Console.OpenStandardInput();var output=Console.OpenStandardOutput();var tx=new Thread(()=>{try{var b=new byte[65536];int n;while((n=input.Read(b,0,b.Length))>0){int offset=0;while(offset<n){var block=new byte[n-offset];Buffer.BlockCopy(b,offset,block,0,block.Length);int done=send(s,block,block.Length,0);if(done<=0){int error=WSAGetLastError();if(Volatile.Read(ref socketClosed)==0)transmitError="蓝牙发送失败，Windows错误码="+error;return;}offset+=done;}}}catch(IOException){if(Volatile.Read(ref socketClosed)==0)transmitError="蓝牙桥接输入管道已断开";}finally{close();}});tx.IsBackground=true;tx.Start();
  var rx=new byte[65536];int count;while((count=recv(s,rx,rx.Length,0))>0){output.Write(rx,0,count);output.Flush();}
  if(transmitError!=null)throw new Exception(transmitError);
  if(count<0&&Volatile.Read(ref socketClosed)==0)throw new Exception("蓝牙接收失败，Windows错误码="+WSAGetLastError());
 }finally{close();WSACleanup();}}
 static int Main(string[] args){Console.OutputEncoding=new UTF8Encoding(false);try{if(args.Length==0)return 2;if(args[0]=="list"){List();return 0;}if(args[0]=="bluetooth"){Bluetooth(args[1]);return 0;}
  if(args[0]=="wlan-current" && args.Length>=2 && (args[1]=="metadata" || args[1]=="credentials")){
   Console.Write(new JavaScriptSerializer().Serialize(Wlan.Current(args.Length>2?args[2]:null,args[1]=="credentials")));
   return 0;
  }
  if(args[0]=="protect"||args[0]=="unprotect"){var m=new MemoryStream();Console.OpenStandardInput().CopyTo(m);var data=args[0]=="protect"?ProtectedData.Protect(m.ToArray(),null,DataProtectionScope.CurrentUser):ProtectedData.Unprotect(m.ToArray(),null,DataProtectionScope.CurrentUser);Console.OpenStandardOutput().Write(data,0,data.Length);return 0;}return 2;
 }catch(Exception e){Console.Error.Write(e.Message);return 1;}}
}
