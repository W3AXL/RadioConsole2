using daemon;
using rc2_core;
using Serilog;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using RadioConsole.Protocol;

namespace moto_sb9600
{
    /// <summary>
    /// Config object used to parse YML config for SB9600 control
    /// </summary>
    public class MotoSb9600Config
    {
        /// <summary>
        /// Serial port name
        /// </summary>
        public string SerialPort = "";
        /// <summary>
        /// SB9600 control head type
        /// </summary>
        public SB9600.HeadType ControlHeadType = SB9600.HeadType.W9;
        /// <summary>
        /// Whether to reset the radio on initial connect
        /// </summary>
        public bool ResetOnConnect = true;
        /// <summary>
        /// Whether to use RX LEDs as an additional RX state trigger
        /// </summary>
        public bool UseLedsForRx = false;
        /// <summary>
        /// Whether to invert the expected polarity of the BUSY control line
        /// </summary>
        public bool InvertBusy = false;
        /// <summary>
        /// Whether to passively monitor the SB9600 line (prevents radio control)
        /// </summary>
        public bool PassiveMonitor = false;
        /// <summary>
        /// Softkey binding dictionary
        /// </summary>
        public Dictionary<ControlHeads.ButtonName, string> SoftkeyBindings;
    }

    public class MotoSb9600Radio : rc2_core.Radio
    {
        private SB9600 sb9600;

        internal Dictionary<ControlHeads.ButtonName, SoftkeyName> softkeyBindings = new();

        /// <summary>
        /// Initialize a new Motorola SB9600 radio
        /// </summary>
        /// <param name="name">Radio name</param>
        /// <param name="desc">Radio description</param>
        /// <param name="rxOnly">Whether radio is rx-only or not</param>
        /// <param name="listenAddress">daemon listen address</param>
        /// <param name="listenPort">daemon list port</param>
        /// <param name="allowedNetworks">list of allowed networks for the daemon</param>
        /// <param name="sb9600Config">SB9600 configuration object</param>
        /// <param name="txAudioSampleRate">audio samplerate for the TX audio to the radio</param>
        /// <param name="consoleSoftkeys">list of softkeys available to the console</param>
        /// <param name="zoneLookups">Zone text lookups</param>
        /// <param name="chanLookups">Channel text lookups</param>
        /// <param name="reportLatency">Whether to enable audio latency logging</param>
        /// <param name="reportRtt">Whether to enable round-trip time logging</param>
        public MotoSb9600Radio(
            string name, string desc, bool rxOnly,
            IPAddress listenAddress, int listenPort, List<IPNetwork> allowedNetworks,
            MotoSb9600Config sb9600Config,
            int txAudioSampleRate,
            List<SoftkeyName> consoleSoftkeys,
            List<TextLookup> zoneLookups = null, List<TextLookup> chanLookups = null,
            bool reportLatency = false, bool reportRtt = false
            ) : base(name, desc, rxOnly, listenAddress, listenPort, allowedNetworks, consoleSoftkeys, zoneLookups, chanLookups, txAudioSampleRate, reportLatency, reportRtt)
        {
            // Parse the softkey config dict into the correct SoftkeyName mappings
            foreach (KeyValuePair<ControlHeads.ButtonName, string> binding in sb9600Config.SoftkeyBindings)
            {
                if (binding.Value != null)
                    softkeyBindings.Add(binding.Key, ConfigMapping.GetSoftkeyName(binding.Value));
            }
            // Init SB9600
            sb9600 = new SB9600(sb9600Config, this);
            sb9600.StatusCallback += () => {
                RadioStatusCallback();
            };
        }

        /// <summary>
        /// Start the base radio as well as the SB9600 services
        /// </summary>
        /// <param name="reset"></param>
        public override void Start(bool reset = false)
        {
            Log.Information($"Starting new Motorola SB9600 radio instance");
            base.Start();
            sb9600.Start();
        }

        /// <summary>
        /// Stop the base radio as well as the SB9600 services
        /// </summary>
        public override void Stop()
        {
            base.Stop();
            sb9600.Stop();
        }

        public override bool ChangeChannel(bool down)
        {
            return sb9600.ChangeChannel(down);
        }

        public override bool SetTransmit(bool tx)
        {
            return sb9600.SetTransmit(tx);
        }

        public override bool PressButton(SoftkeyName name)
        {
            return sb9600.PressButton(name);
        }

        public override bool ReleaseButton(SoftkeyName name)
        {
            return sb9600.ReleaseButton(name);
        }

    }
}
