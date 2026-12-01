using daemon;
using FFmpeg.AutoGen;
using rc2_core;
using Serilog;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using SIPSorceryMedia.Abstractions;
using xcmp;
using xcmp.connection;
using System.ComponentModel.DataAnnotations;
using System.Collections.Concurrent;
using System.Drawing;
using MathNet.Numerics;

namespace moto_xcmp
{
    /// <summary>
    /// Config object used to parse YML config for SB9600 control
    /// </summary>
    public class MotoXcmpConfig
    {
        /// <summary>
        /// Address for the radio's XCMP interface when using IP connection
        /// </summary>
        public IPAddress Address;
        /// <summary>
        /// Port name for the radio's XCMP interface when using serial PPP connection
        /// </summary>
        public string SerialPort;
        /// <summary>
        /// Baudrate to use for the serial connection
        /// </summary>
        public int Baudrate;
        /// <summary>
        /// Path to the pppd binary for use with wvdial
        /// </summary>
        public string PppdPath;
        /// <summary>
        /// List of 4 keys for XCMP authentication
        /// </summary>
        public List<UInt32> XcmpKeys;
        /// <summary>
        /// Delta value for XCMP autnentication
        /// </summary>
        public UInt32 XcmpDelta;
    }

    public class MotoXcmpRadio : rc2_core.Radio
    {
        /// <summary>
        /// The underlying XCMP connection for this radio
        /// </summary>
        private XCMP xcmp;
        /// <summary>
        /// Queue for outgoing XCMP messages
        /// </summary>
        private ConcurrentQueue<XCMP.XcmpMessage> msgQueue = new ConcurrentQueue<XCMP.XcmpMessage>();
        
        /// <summary>
        /// Trackers for the radio's current zone/channel numbers to detect channel changes
        /// </summary>
        private UInt16 zoneNumber = 0xFFFF;
        private UInt16 chanNumber = 0xFFFF;
        /// <summary>
        /// Variable that tracks if a status update is required so we don't constantly spam the console
        /// </summary>
        private bool statusUpdated = false;
        /// <summary>
        /// Cancellation token for any task threads we start
        /// </summary>
        private CancellationTokenSource ts;
        private CancellationToken ct;

        /// <summary>
        /// Initialize a new XCMP radio connection
        /// </summary>
        /// <param name="name"></param>
        /// <param name="desc"></param>
        /// <param name="rxOnly"></param>
        /// <param name="listenAddress"></param>
        /// <param name="listenPort"></param>
        /// <param name="xcmpConn"></param>
        /// <param name="txAudioCallback"></param>
        /// <param name="txAudioSampleRate"></param>
        /// <param name="rtcFormatCallback"></param>
        /// <param name="softkeys"></param>
        /// <param name="zoneLookups"></param>
        /// <param name="chanLookups"></param>
        public MotoXcmpRadio(
            string name, string desc, bool rxOnly,
            IPAddress listenAddress, int listenPort,
            XCMPBaseConnection xcmpConn,
            Action<short[]> txAudioCallback, int txAudioSampleRate, Action<AudioFormat> rtcFormatCallback,
            List<rc2_core.SoftkeyName> softkeys,
            List<rc2_core.TextLookup> zoneLookups = null, List<rc2_core.TextLookup> chanLookups = null
            ) : base(name, desc, rxOnly, listenAddress, listenPort, softkeys, zoneLookups, chanLookups, txAudioCallback, txAudioSampleRate, rtcFormatCallback)
        {
            // Init XCMP connection
            xcmp = new XCMP(xcmpConn);
            // Bind receive event
            xcmp.OnReceive += onMessage;
            // Setup cancellation token
            ts = new CancellationTokenSource();
            ct = ts.Token;
        }

        /// <summary>
        /// Start the base radio as well as the SB9600 services
        /// </summary>
        /// <param name="reset"></param>
        public override void Start(bool reset = false)
        {
            Log.Information("Starting new Motorola XCMP radio instance");
            base.Start(reset);
            xcmp.Connect().GetAwaiter().GetResult();
            Log.Debug("XCMP runtime started");
            Status.State = RadioState.Idle;
            // Start status listener
            Task.Run(() => { statusListener(ct); }, ct);
            // Get initial zone/channel
            xcmp.QueryCurrentZoneChannel().GetAwaiter().GetResult();
        }

        /// <summary>
        /// Stop the base radio as well as the SB9600 services
        /// </summary>
        public override void Stop()
        {
            Log.Information($"Stopping XCMP radio...");
            // Stop status listener
            ts.Cancel();
            // Stop base radio
            base.Stop();
            // Dekey if transmitting
            if (Status.State == RadioState.Transmitting)
                xcmp.Dekey().GetAwaiter().GetResult();
            // Disconnect from xcmp
            xcmp.Disconnect().GetAwaiter().GetResult();
        }

        private void onMessage(object sender, XCMP.XcmpMessage msg)
        {
            // Handle different XCMP messages
            switch (msg.Opcode)
            {
                // Channel/Zone Select Message
                case Opcode.CHZNSEL:
                    // Decode
                    XCMP.ChanZoneSelectMsg chznsel = new XCMP.ChanZoneSelectMsg(msg);
                    // Store retrieved zone/channel here
                    UInt16 newZone = 0;
                    UInt16 newChan = 0;
                    // We can obtain the new selected zone/channel from a broadcast or a ZONE_CHAN_QUERY response
                    if ((chznsel.MsgType == MsgType.BROADCAST) ||
                        (chznsel.MsgType == MsgType.RESPONSE && chznsel.Result == Result.SUCCESS && chznsel.Function == ChanZoneSelFunction.QUERY_ZONE_CHAN))
                    {
                        newZone = chznsel.ZoneNumber;
                        newChan = chznsel.ChanNumber;
                    }
                    // Check if we need to update either (values of 0 in the message mean they should be ignored)
                    if (newZone > 0 && newZone != zoneNumber)
                    {
                        zoneNumber = newZone;
                        Log.Verbose("Got new zone number {num} from radio, querying for new display text", zoneNumber);
                        _ = xcmp.QueryZoneAlias(zoneNumber);
                    }
                    if (newChan > 0 && newChan != chanNumber)
                    {
                        chanNumber = newChan;
                        Log.Verbose("Got new channel number {num} from radio, querying for new display text", chanNumber);
                        _ = xcmp.QueryChannelAlias(zoneNumber, chanNumber);
                    }
                    break;
                // Response to a codeplug read (used for getting channel parameters)
                case Opcode.CODEPLUG_READ:
                    // Decode manually because these messages get messy quick (TODO: include better parsing in XCMPSharp)
                    if (msg.Result == Result.SUCCESS)
                    {
                        // Get first block ID
                        UInt16 blockId1 = BitConverter.ToUInt16(msg.Data.Take(2).Reverse().ToArray());
                        // Switch on the first block index
                        switch (blockId1)
                        {
                            case (UInt16)XCMP.CodeplugBlockIndex.ZONE_NUMBER:
                                // Get Zone Number
                                UInt16 z = BitConverter.ToUInt16(msg.Data.Skip(2).Take(2).Reverse().ToArray());
                                // Ignore if it's not the current zone
                                if (z != zoneNumber)
                                {
                                    Log.Warning("Got CODEPLUG_READ for zone index {idx} different from current zone {z}!", z, zoneNumber);
                                    return;
                                }
                                // See if this is a message for a channel in the zone
                                UInt16 blockId2 = BitConverter.ToUInt16(msg.Data.Skip(4).Take(2).Reverse().ToArray());
                                if (blockId2 == (UInt16)XCMP.CodeplugBlockIndex.CHANNEL_NUMBER)
                                {
                                    // Check the channel index
                                    UInt16 c = BitConverter.ToUInt16(msg.Data.Skip(6).Take(2).Reverse().ToArray());
                                    if (c != chanNumber)
                                    {
                                        Log.Warning("Got CODEPLUG_READ for channel index {idx} different from current zone {c}!", c, chanNumber);
                                        return;
                                    }
                                    // See if this is a channel alias message
                                    UInt16 fieldId = BitConverter.ToUInt16(msg.Data.Skip(8).Take(2).Reverse().ToArray());
                                    if (fieldId == (UInt16)XCMP.CodeplugFieldID.CHANNEL_ALIAS)
                                    {
                                        // Parse the alias (we -1 the length because GetString doesn't ignore the null terminator)
                                        UInt16 aliasLength = BitConverter.ToUInt16(msg.Data.Skip(10).Take(2).Reverse().ToArray());
                                        string chanAlias = Encoding.ASCII.GetString(msg.Data.Skip(12).Take(aliasLength - 1).ToArray()).Trim();
                                        if (Status.ChannelName != chanAlias)
                                        {
                                            Log.Verbose("Got new zone alias for selected channel: {alias}", chanAlias);
                                            Status.ChannelName = chanAlias;
                                            statusUpdated = true;
                                        }
                                    }
                                }
                                // Otherwise see if this is a zone alias message
                                else if (blockId2 == (UInt16)XCMP.CodeplugFieldID.ZONE_ALIAS)
                                {
                                    // Parse the alias (we -1 the length because GetString doesn't ignore the null terminator)
                                    UInt16 aliasLength = BitConverter.ToUInt16(msg.Data.Skip(6).Take(2).Reverse().ToArray());
                                    string zoneAlias = Encoding.ASCII.GetString(msg.Data.Skip(8).Take(aliasLength - 1).ToArray()).Trim();
                                    if (Status.ZoneName != zoneAlias)
                                    {
                                        Log.Verbose("Got new zone alias for selected zone: {alias}", zoneAlias);
                                        Status.ZoneName = zoneAlias;
                                        statusUpdated = true;
                                    }
                                }
                                break;
                            default:
                                Log.Warning("Unhandled CODEPLUG_READ block ID {id:X}", blockId1);
                                break;
                        }
                    }
                    break;
                // Scan Control
                case Opcode.SCANCTRL:
                    // Decode
                    XCMP.ScanControlMsg scanCtrl = new XCMP.ScanControlMsg(msg);
                    // Handle
                    if (scanCtrl.MsgType == MsgType.RESPONSE)
                    {
                        
                    }
                    else if (scanCtrl.MsgType == MsgType.BROADCAST)
                    {
                        
                    }
                    break;
                // Default handler for any opcodes
                default:
                    Log.Warning("Radio.MotoXCMP Unhandled XCMP message opcode {name} ({opcode:X})", Enum.GetName(msg.Opcode), msg.Opcode);
                    break;
            }
        }

        private void statusListener(CancellationToken ct)
        {
            Log.Verbose("Started status listener thread");
            while (!ct.IsCancellationRequested)
            {
                // We only update every 100 ms
                Thread.Sleep(100);
                if (statusUpdated)
                {
                    StatusCallback();
                    statusUpdated = false;
                }
            }
            Log.Verbose("Stopped status listener thread");
        }

        public override bool ChangeChannel(bool down)
        {
            return xcmp.ChangeChannel(down).GetAwaiter().GetResult();
        }

        public override bool SetTransmit(bool tx)
        {
            if (tx)
                return xcmp.Keyup().GetAwaiter().GetResult();
            else
                return xcmp.Dekey().GetAwaiter().GetResult();
        }

        public override bool PressButton(rc2_core.SoftkeyName name)
        {
            // TODO
            return false;
        }

        public override bool ReleaseButton(rc2_core.SoftkeyName name)
        {
            // TODO
            return false;
        }
    }
}
