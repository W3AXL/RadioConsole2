/***********************************************************************************
    Imports
***********************************************************************************/

// Local file imports
import * as Cfg from "./lib/Config"
import { RequestTracker } from './lib/RequestTracker'
import { handleHello, nowMicros } from "./lib/Protocol"
import { RadioAudioReceiver, MicCaptureManager } from "./lib/AudioPipeline"
import { Envelope, RadioCommandType, RadioStatus, RadioState, SoftkeyName, ScanState, PriorityState, SoftkeyState, PowerState, AudioSource, AudioCodec } from "./generated/RC2Proto"
import { DtmfGenerator, AlertToneGenerator, AlertToneMode } from "./lib/Tones"
import { defaultConfig } from "./lib/DefaultConfig.js"

// Library Imports
import dayjs from "dayjs"
import utc from 'dayjs/plugin/utc';
dayjs.extend(utc);

/***********************************************************************************
    Global Constants
***********************************************************************************/

const RX_LATENCY_REPORT_INTERVAL_MS = 120_000;

/***********************************************************************************
    Global Variables
***********************************************************************************/

// Default Config, overwritten from main.js on page load
var config: Cfg.Configuration = defaultConfig as Cfg.Configuration;

// Defualt radio state on creation, before connection
const initRadioStatus : RadioStatus = {
    name: "",
    description: "",
    state: RadioState.DISCONNECTED,
    zoneName: "Disconnected",
    channelName: "",
    callerId: "",
    scanState: ScanState.SCAN_STATE_UNSPECIFIED,
    priorityState: PriorityState.PRIORITY_STATE_UNSPECIFIED,
    powerState: PowerState.POWER_STATE_UNSPECIFIED,
    softkeys: [],
    monitor: false,
    secure: false,
    direct: false,
    errorMsg: ""
}

/**
 * Storage for radio card HTML elements
 */
interface RadioHtmlElements {
    idBase: string,
    card?: HTMLDivElement,
    txBar?: HTMLDivElement,
    rxBar?: HTMLDivElement
}

interface RadioAudioSource {
    filterNode: BiquadFilterNode,
    agcNode: DynamicsCompressorNode,
    makeupNode: GainNode,
    gainNode: GainNode,
    muteNode: GainNode,
    panNode: StereoPannerNode,
    analyzerNode: AnalyserNode,
    leftSpkr: boolean,
    rightSpkr: boolean,
    analyzerData?: Float32Array<ArrayBuffer>,
}

/**
 * Interface representing an instantiated radio loaded from config
 * All config parameters are stored in the corresponding config.radios item
 */
interface Radio {
    cfg: Cfg.Radio,
    status?: RadioStatus,
    requests?: RequestTracker,
    handshakeComplete: boolean,
    connection?: WebSocket,
    envSeq: number,
    audioReceiver?: RadioAudioReceiver,
    audioSource?: RadioAudioSource,
    pendingMuteTimeout?: NodeJS.Timeout,
    elements: RadioHtmlElements
}

// Master list of radios, populated after config is read and used for all radio connections
var radios: Radio[] = [];

/**
 * Parameters for an AGC setup
 */
interface AgcParams {
    threshold: number,
    knee: number,
    ratio: number,
    attack: number,
    release: number,
    makeup: number,  
}

/**
 * Objects required for the input (mic) audio chain
 */
interface AudioInputChain {
    micStream?: MediaStreamAudioSourceNode,
    micCaptureManager?: MicCaptureManager,
    analyzer?: AnalyserNode,
    analyzerData?: Float32Array<ArrayBuffer>,
    volume?: GainNode,
    meter?: HTMLDivElement,
}

/**
 * Objects required for the output (speaker) audio chain
 */
interface AudioOutputChain {
    analyzer?: AnalyserNode,
    analyzerData?: Float32Array,
    volume?: GainNode,
    meter: HTMLDivElement,
    agc?: AgcParams
}

/**
 * Interface representing the console's audio objects, settings, and nodes
 */
interface Audio {
    context?: AudioContext,
    running: boolean,
    inputChain: AudioInputChain,
    outputChain: AudioOutputChain,
    dtmf?: DtmfGenerator,
    alert?: AlertToneGenerator,
    lowpassCutoff: number,
    micUnmuteDelay: number,
    micMuteDelay: number,
    rxMuteDelay: number
}

// Overall audio config/storage variable
var audio : Audio = {
    // Audio context starts as null until we open it
    context: null,
    // Flag for whether we've done initial setup
    running: false,
    // Input chain
    inputChain: {
        meter: document.querySelector<HTMLDivElement>("#meter-mic"),
    },
    // Output Chain
    outputChain: {
        meter: document.querySelector<HTMLDivElement>("#meter-spkr"),
        agc: {
            threshold: -50.0,
            knee: 40.0,
            ratio: 8.0,
            attack: 0.0,
            release: 0.3,
            makeup: 1.1
        }
    },
    // TX/RX audio filter cutoff (hz)
    lowpassCutoff: 4000,
    // Delay for unmuting microphone after PTT (for ignoring the TPT tone)
    micUnmuteDelay: 450,
    // Delay for muting the mic after PTT is released (to account for PC audio latency)
    micMuteDelay: 100,
    // Delay for muting radio RX audio at the end of a call
    rxMuteDelay: 200
}

const userMediaSettings = {
    audio: {
        autoGainControl: false,
        channelCount: 1,
        echoCancellation: false,
        latency: 0,
        noiseSuppression: false,
        sampleRate: 48000,
        sampleSize: 16,
        volume: 1.0
    }
}

// DTMF array
const dtmfFrequencies = {
	"1": {f1: 697, f2: 1209},
	"2": {f1: 697, f2: 1336},
	"3": {f1: 697, f2: 1477},
    "A": {f1: 697, f2: 1633},
	"4": {f1: 770, f2: 1209},
	"5": {f1: 770, f2: 1336},
	"6": {f1: 770, f2: 1477},
    "B": {f1: 770, f2: 1633},
	"7": {f1: 852, f2: 1209},
	"8": {f1: 852, f2: 1336},
	"9": {f1: 852, f2: 1477},
    "C": {f1: 852, f2: 1633},
	"*": {f1: 941, f2: 1209},
	"0": {f1: 941, f2: 1336},
	"#": {f1: 941, f2: 1477},
    "D": {f1: 941, f2: 1633}
}

const dtmfTiming = {
    "initialDelay": 250,
    "digitDuration": 200,
    "digitDelay": 100
}

// Midi Message Types
const midiMsgTypes = {
    NOTE_OFF:       0x8,
    NOTE_ON:        0x9,
    POLY_AFTER:     0xA,
    CTRL_CHANGE:    0xB,
    PGM_CHANGE:     0xC,
    CHAN_AFTER:     0xD,
    PITCH_WHEEL:    0xE,
}

// Flag to start/stop animation callback for audio meters (to save CPU when we're not doing anything)
var audio_playing = false;

// Flag to unmute the mic on receipt of a startTx ACK from the radio
var txUnmuteMic = false;

// Whether the alert tones are currently playing
var alertTonesInProgress = false;

// Whether the alert PTT has been overridden by a normal PTT
var alertPttOverride = false;

// Timeout that starts alert tone transmit
var alertStartTimeout = null;

// Timeout that ends TX after console alert delay
var alertStopTimeout = null;

// Whether DTMF tones are currently being sent
var dtmfInProgress = false;

// Storage for mic mute/unmute timeouts, so we can cancel them if needed
var micUnmuteTimeout: ReturnType<typeof setTimeout> | null = null;
var micMuteTimeout: ReturnType<typeof setTimeout> | null = null;

// Stuck button timeout
var stuckButtonTimeout = null;

// Radio Card Tempalte
const radioCardTemplate : HTMLTemplateElement = document.querySelector<HTMLTemplateElement>('#card-template');

// Alert Dialog Template
const alertTemplate = document.querySelector("#alert-dialog-template");

// Extension websocket connection
var extensionWs = null;

// Whether we're currently editing a radio
var editingRadioIdx = -1;

/***********************************************************************************
    State variables
***********************************************************************************/

// Detected timezone
var timeZone = "";
// Selected radio
var selectedRadioIdx : number = null;
// PTT state
var pttActive = false;
// Menu state
var menuOpen = false;
// server disconnect commanded
var disconnecting = false;

// Softkey page
var softkeyPage = 0;
var maxPages = 0;

/***********************************************************************************
    Page Setup Functions
***********************************************************************************/

// Populate version callback
window.electronAPI.getVersion((event, data) => {
    console.debug(`Got version string from main.js: ${data}`);
    document.querySelector("#navbar-version").innerHTML = data;
});

/**
 * Page load function. Starts timers, etc.
 */
function pageLoad() {
    console.log("Starting client runtime");

    // Populate config
    populateConfigOptions();

    // Query radio config from client.json
    readConfig();

    // Get client timezone
    const d = new Date();
    timeZone = d.toLocaleString('en', { timeZoneName: 'short' }).split(' ').pop();

    // Bind static page event handlers
    bindStaticEvents();

    // Setup clock timer
    setInterval(updateClock, 100);
}

/**
 * Populate the HTML config boxes with valid config options
 */
function populateConfigOptions() {

}

/**
 * Bind click/mouse callbacks to HTML elements in the static, non-radio card DOM
 */
function bindStaticEvents() {
    // Softkey buttons
    document.querySelector("#leftarrow").addEventListener('click', button_left);
    document.querySelector("#softkey1").addEventListener('mousedown', () => { pressSoftkey(1); });
    document.querySelector("#softkey2").addEventListener('mousedown', () => { pressSoftkey(2); });
    document.querySelector("#softkey3").addEventListener('mousedown', () => { pressSoftkey(3); });
    document.querySelector("#softkey4").addEventListener('mousedown', () => { pressSoftkey(4); });
    document.querySelector("#softkey5").addEventListener('mousedown', () => { pressSoftkey(5); });
    document.querySelector("#softkey6").addEventListener('mousedown', () => { pressSoftkey(6); });
    document.querySelector("#softkey1").addEventListener('mouseup', () => { releaseSoftkey(1); });
    document.querySelector("#softkey2").addEventListener('mouseup', () => { releaseSoftkey(2); });
    document.querySelector("#softkey3").addEventListener('mouseup', () => { releaseSoftkey(3); });
    document.querySelector("#softkey4").addEventListener('mouseup', () => { releaseSoftkey(4); });
    document.querySelector("#softkey5").addEventListener('mouseup', () => { releaseSoftkey(5); });
    document.querySelector("#softkey6").addEventListener('mouseup', () => { releaseSoftkey(6); });
    document.querySelector("#rightarrow").addEventListener('click', button_right);
    // Channel up/down buttons
    document.querySelector("#chan-up").addEventListener('click', () => { changeChannel(false); });
    document.querySelector("#chan-down").addEventListener('click', () => { changeChannel(true); });
    // PTT button
    document.querySelector("#ptt").addEventListener('mousedown', () => { startPtt(true); });
    document.querySelector("#ptt").addEventListener('mouseup', () => { stopPtt(); });
    // Alert buttons
    document.querySelector("#alert-bar-icon").addEventListener('click', alertBar);
    document.querySelector("#alert1").addEventListener('mousedown', () => { startAlert(1); });
    document.querySelector("#alert2").addEventListener('mousedown', () => { startAlert(2); });
    document.querySelector("#alert3").addEventListener('mousedown', () => { startAlert(3); });
    document.querySelector("#alert1").addEventListener('mouseup', () => { stopAlert(); });
    document.querySelector("#alert2").addEventListener('mouseup', () => { stopAlert(); });
    document.querySelector("#alert3").addEventListener('mouseup', () => { stopAlert(); });
    // Popup buttons
    document.querySelectorAll(".btn-popup-close").forEach((closebtn) => { closebtn.addEventListener('click', (event) => {closePopup(event.currentTarget as HTMLElement); })});
    document.querySelector(".btn-save-config").addEventListener('click', saveConfig);
    // Dimmed background click event
    document.querySelector<HTMLDivElement>("#body-dimmer").addEventListener('click', () => { closePopup(null) });
    // Menu sidebar button
    document.querySelector("#btn-mainmenu").addEventListener('click', toggleMainMenu);
    // Edit radios button
    document.querySelector("#navbar-edit").addEventListener('click', () => {
        showConfigPopup("#edit-radios-popup");
    });
    // Edit radio dialog
    document.querySelector("#btn-add-radio").addEventListener('click', showAddRadioDialog);
    // Extension connect buttons
    document.querySelector("#navbar-ext").addEventListener('click', extensionConnect);
    document.querySelector("#connect-extension").addEventListener('click', extensionConnect);
    // Power button (connect/disconnect all)
    document.querySelector("#navbar-connect").addEventListener('click', connectAllButton);
    // Volume slider
    document.querySelector("#console-volume").addEventListener('input', volumeSlider);
    // Sidebar buttons
    document.querySelector("#btn-sidebar-cfg-client").addEventListener('click', () => {
        showConfigPopup("#client-config-popup");
        toggleMainMenu();
    });
    document.querySelector("#btn-sidebar-cfg-periph").addEventListener('click', () => {
        showPeriphConfig();
        toggleMainMenu();
    });
    document.querySelector("#btn-sidebar-cfg-ext").addEventListener('click', () => {
        showConfigPopup("#extension-config-popup");
        toggleMainMenu();
    });
}

// Keydown handler
document.addEventListener("keydown", function (e) {
    switch (e.key) {
        // Spacebar
        case " ":
            e.preventDefault();
            // Start PTT if not already TXing
            if (!pttActive) {
                startPtt(true);
            }
            // Handle alert tone override
            else if (pttActive && alertTonesInProgress) {
                startPtt(false);
            }
            break;
    }
});

// Keyup handler
document.addEventListener("keyup", function (e) {
    switch (e.key) {
        // Spacebar
        case " ":
            e.preventDefault();
            stopPtt();
            break;
    }
});

// Handle losing focus of the window
window.addEventListener("blur", () => {
    if (pttActive) {
        console.warn("Killing active PTT due to window focus lost")
        stopPtt();
    }
});

// Bind pageLoad function to document load
document.addEventListener("DOMContentLoaded", () => {
    pageLoad();
})

/***********************************************************************************
    Peripheral Functions
***********************************************************************************/

// We save the last serialPTT status so we only start/stop on change
var serialPttStatus: boolean = false;

// Show the peripheral config window
async function showPeriphConfig() {
    // Show the window
    const result = await window.electronAPI.showPeriphConfig(config.peripherals);
}

// Peripheral config save
window.electronAPI.savePeriphConfig((event, data) => {
    console.debug("Received new peripheral config");
    console.debug(data);
    config.peripherals = data as Cfg.PeripheralConfig;
    saveConfig();
});

// Callback for handling serial port control line status
window.electronAPI.serialPortStatus((event, status) => {
    // Handle PTT if enabled
    if (config.peripherals.serial.enabled) {
        const pttLine = config.peripherals.serial.pttLine as Cfg.SerialControlInput;
        var newStatus : boolean | null = null;
        if (pttLine === Cfg.SerialControlInput.CTS) {
            newStatus = status.cts;
        } else if (pttLine === Cfg.SerialControlInput.DCD) {
            newStatus = status.dcd;
        } else if (pttLine === Cfg.SerialControlInput.DSR) {
            newStatus = status.dsr;
        }
        // If we got a status, check against the current
        if (newStatus != null) {
            // If nothing has changed, return
            if (newStatus == serialPttStatus) {
                return;
            }
            // Start TX if we're not already
            if (newStatus && !pttActive) {
                console.debug(`Serial port ${config.peripherals.serial.pttLine} triggering PTT`);
                startPtt(true);
            }
            // Handle alert tone override
            else if (newStatus && pttActive && alertTonesInProgress) {
                startPtt(false);
            }
            // Stop
            else if (!newStatus && pttActive) {
                console.debug(`Serial port ${config.peripherals.serial.pttLine} releasing PTT`);
                stopPtt();
            }
            // Store new status
            serialPttStatus = newStatus;
        }
    }
});

// Handler for MIDI messages recieved
window.electronAPI.gotMidiMessage((event, msg) => {
    const midiConfig = config.peripherals.midi;
    // If MIDI isn't enabled, do nothing
    if (!midiConfig.enabled) {
        return;
    }
    // Check master PTT
    if (midiConfig.masterPtt.channel == msg.chan && midiConfig.masterPtt.number == msg.num)
    {
        // handle Midi Keyup
        if (msg.type == midiMsgTypes.NOTE_ON && !pttActive)
        {
            console.debug("Starting PTT from MIDI master PTT note on");
            startPtt(true);
        }
        // Handle alert tone override case
        else if (msg.type == midiMsgTypes.NOTE_ON && pttActive && alertTonesInProgress)
        {
            startPtt(false);
        }
        // Handle MIDI dekey
        else if (msg.type == midiMsgTypes.NOTE_OFF && pttActive)
        {
            console.debug("Stopping PTT from MIDI master PTT note off");
            stopPtt();
        }
    }
    // Check master volume
    else if (midiConfig.masterVol.channel == msg.chan && midiConfig.masterVol.number == msg.num)
    {
        if (msg.type == midiMsgTypes.CTRL_CHANGE)
        {
            // Get new volume scaled
            const newVolume = (msg.data / 127.0).toFixed(2);
            // Set
            setVolume(newVolume);
        }
    }
});

/***********************************************************************************
    Radio UI Functions
***********************************************************************************/

/**
 * Select a radio
 * @param {string} id the id of the radio to select
 */
function selectRadio(idx: number) {
    // Get radio
    const radio = radios[idx];
    // Check that the radio is connected before we select it
    if (radio.status.state == RadioState.DISCONNECTED) { return; }
    // Log
    console.debug("Selecting radio " + radio.cfg.name);
    // If the radio was already selected, deselect it
    if (selectedRadioIdx == idx) {
        // Deselect all radio cards
        deselectRadios();
        // Remove the selected class
        radio.elements.card.classList.remove("selected");
        // Disable the radio controls
        updateRadioControls();
        // Update the variables
        selectedRadioIdx = null;
        // Update stream volumes
        updateRadioAudio();
    } else {
        // Deselect all radio cards
        deselectRadios();
        // Select the new radio card
        radio.elements.card.classList.add("selected");
        // Update the selected variable
        selectedRadioIdx = idx;
        // Update controls
        updateRadioControls();
        updateRadioAudio();
    }
    // Update the extension
    exUpdateSelected();
}

/**
 * Deselect all radios
 */
function deselectRadios() {
    // Stop PTT if we're transmitting
    stopPtt();
    // Remove selected class from all radio cards
    radios.forEach((radio) => {
        radio.elements.card.classList.remove("selected");
    });
    // Set selected radio to null
    selectedRadioIdx = null;
    // Update controls
    updateRadioControls();
}

/**
 * Populate radio cards based on the radios in radios[] and bind their buttons
 */
function populateRadios() {
    console.debug("Populating radio cards from initial config");
    // Add a card for each radio in the list
    radios.forEach((radio, index) => {
        console.info("Adding radio " + radio.cfg.name);
        console.debug(radio);
        // Add the radio card
        addRadioCard(index);
        // Update edit list
        addRadioToEditTable(index);
        // Populate its text
        updateRadioCard(index);
    });
}

/**
 * Add a radio card with the specified id and name
 * @param {idx} index of the radio in the radios[] list
 */
function addRadioCard(idx: number) {
    // Get radio from list
    const radio = radios[idx];

    // Log
    console.debug(`Adding card for radio ${idx} (${radio.cfg.name}), html id ${radio.elements.idBase}`);

    // Clone the radio card template
    var newCard : DocumentFragment = <DocumentFragment>radioCardTemplate.content.cloneNode(true);

    // Update basic info
    newCard.querySelector(".radio-card").classList.add(radio.cfg.color);
    newCard.querySelector(".radio-card").id = radio.elements.idBase;
    newCard.querySelector(".radio-card").setAttribute("data-radio-idx", idx.toString());
    newCard.querySelector(".radio-card .header h2").textContent = radio.cfg.name;

    // Bind card click event
    newCard.querySelector(".radio-card").addEventListener('click', (event) => {
        // Prevent continual propagation
        event.stopPropagation();
        event.stopImmediatePropagation();
        // Select the radio
        selectRadio(idx);
    });
    // Bind connect button click event
    newCard.querySelector(".btn-connect").addEventListener('click', (event) => {
        // Prevent propogation
        event.stopPropagation();
        event.stopImmediatePropagation();
        connectButton(idx);
    });
    // Bind mute button
    newCard.querySelector(".btn-mute").addEventListener('click', (event) => {
        event.stopPropagation();
        event.stopImmediatePropagation();
        muteButton(idx);
    });
    // Bind restart button
    newCard.querySelector(".btn-restart").addEventListener('click', (event) => {
        event.stopPropagation();
        event.stopImmediatePropagation();
        restartButton(idx);
    })
    // Bind DTMF events
    newCard.querySelector(".btn-dtmf-dropdown").addEventListener('click', (event: MouseEvent) => {
        showDTMFMenu(event);
    })
    newCard.querySelector(".dtmf-dropdown .dtmf-table").addEventListener('click', (event) => {
        dtmfPressed(event, event.target);
    });
    // Bind Pan Menu
    newCard.querySelector(".btn-panning-dropdown").addEventListener('click', (event: MouseEvent) => {
        showPanMenu(event);
    })
    // Bind Pan Slider
    newCard.querySelector(".radio-pan").addEventListener('click', (event) => {
        event.stopPropagation();
        event.stopImmediatePropagation();
    })
    newCard.querySelector(".radio-pan").addEventListener('input', (event: MouseEvent) => {
        changePan(event);
    });
    newCard.querySelector(".radio-pan").addEventListener('dblclick', (event: MouseEvent) => {
        centerPan(event);
    });

    // Add the card to the main layout
    document.querySelector("#main-layout").append(newCard);

    // Retrieve and store the new element as a javascript object in the radio array
    radios[idx].elements.card = document.querySelector(`#${radio.elements.idBase}`);

    // Store the audio bars as discrete elements, so we can update them in the animation callback without querying for them every time
    radios[idx].elements.rxBar = radios[idx].elements.card.querySelector("#rx-bar");
    radios[idx].elements.txBar = radios[idx].elements.card.querySelector("#tx-bar");
}

/**
 * Add the specified radio to the radio edit table
 * @param idx index of the radio in the radios[] list
 */
function addRadioToEditTable(idx: number) {
    // Get the radio
    const radio = radios[idx];

    // Get nice pretty display value for pan
    let panValue = "C";
    if (radio.cfg.pan != 0)
    {
        const panPercent: number = Math.abs(radio.cfg.pan / 1.0) * 100;
        if (radio.cfg.pan < 0)
        {
            panValue = `L ${panPercent.toFixed(2)}%`;
        }
        else
        {
            panValue = `R ${panPercent.toFixed(2)}%`;
        }
    }

    // Create HTML content
    const tableRow = document.createElement("tr");
    tableRow.innerHTML = `
        <td class="radio-table-name"></td>
        <td class="radio-table-address"></td>
        <td class="radio-table-port"></td>
        <td class="radio-table-color"></td>
        <td class="radio-table-pan"></td>
        <td class="radio-table-actions">
            <a href="#" class="radio-table-edit" title="Edit"><ion-icon name="create-sharp"></ion-icon></a>
            &nbsp;
            <a href="#" class="radio-table-delete" title="Delete"><ion-icon name="trash-bin-sharp"></ion-icon></a>
        </td>
    `;
    tableRow.querySelector(".radio-table-name").textContent = radio.cfg.name;
    tableRow.querySelector(".radio-table-address").textContent = radio.cfg.address;
    tableRow.querySelector(".radio-table-port").textContent = String(radio.cfg.port);
    tableRow.querySelector(".radio-table-color").textContent = radio.cfg.color;
    tableRow.querySelector(".radio-table-pan").textContent = panValue;
    tableRow.querySelector(".radio-table-edit").addEventListener("click", (event) => {
        event.preventDefault();
        editRadio(radio);
    });
    tableRow.querySelector(".radio-table-delete").addEventListener("click", (event) => {
        event.preventDefault();
        deleteRadio(radio);
    });

    // Get the edit radios table
    const editRadiosTable : HTMLTableElement = <HTMLTableElement>document.querySelector("#edit-radios-table");

    // If the index is smaller than the length of radios in the table right now (ignoring the header row), update the radio at that index
    if (idx + 1 < editRadiosTable.rows.length) {
        console.debug(`Updating edit radio table entry at index ${idx}`)
        editRadiosTable.rows[idx + 1].replaceWith(tableRow);
    }
    // Otherwise, add the new row to the end
    else {
        console.debug(`Adding new radio to edit radio table`);
        editRadiosTable.appendChild(tableRow);
    }
}

/**
 * Show the radio dialog for a new radio (empty)
 */
function showAddRadioDialog()
{
    window.electronAPI.showRadioConfig(null);
}

/**
 * Handle radio edit dialog cancel
 */
window.electronAPI.cancelRadioConfig(() => {
    if (editingRadioIdx >= 0)
    {
        console.debug("Clearing edit radio flag, edit cancelled");
        editingRadioIdx = -1;
    }
});

/**
 * Open the radio dialog to edit an existing radio
 * @param radio the radio to edit
 */
function editRadio(radio: Radio) {
    const idx = radios.indexOf(radio);
    if (idx < 0) {
        alert(`Unable to edit radio ${radio.cfg.name}: could not find radio in list`);
        return;
    }
    // Flag which radio we're editing, so the dialog's save handler knows to update it instead of adding a new one
    editingRadioIdx = idx;
    console.info(`Now editing radio ${radio.cfg.name}`);
    console.debug(radio.cfg);
    // Show the dialog, pre-populated with this radio's config
    window.electronAPI.showRadioConfig(radio.cfg);
}

/**
 * Delete a radio from the config and the console
 * @param radio the radio to delete
 */
function deleteRadio(radio: Radio) {
    const idx = radios.indexOf(radio);
    if (idx < 0) {
        alert(`Unable to delete radio ${radio.cfg.name}: could not find radio in list`);
        return;
    }
    // Every radio card and websocket callback captures its radio's index in radios[], so removing one shifts all the
    // ones after it. That's only safe to do while nothing is connected.
    if (radios.some(isRadioConnectionAlive)) {
        alert("Disconnect all radios before deleting one.");
        return;
    }
    console.info(`Removing radio ${radio.cfg.name}`);
    // Remove from the persisted config and from the live list (radios[i].cfg is the same object as config.radios[i])
    config.radios.splice(idx, 1);
    radios.splice(idx, 1);
    // Rebuild the cards & table, since the indices changed
    rebuildRadioCards();
    // Save
    saveConfig();
}

/**
 * Clear and rebuild every radio card and edit-table row from radios[]
 */
function rebuildRadioCards() {
    // Deselect first (stops PTT if running and resets the controls)
    deselectRadios();
    // Card and element ids are derived from the radio's index, so reassign them to keep them unique
    radios.forEach((radio, idx) => { radio.elements.idBase = `radio${idx}`; });
    // Clear the cards, and every row of the edit table except the header
    document.querySelector("#main-layout").replaceChildren();
    const editRadiosTable = document.querySelector<HTMLTableElement>("#edit-radios-table");
    while (editRadiosTable.rows.length > 1) {
        editRadiosTable.deleteRow(editRadiosTable.rows.length - 1);
    }
    // Rebuild
    populateRadios();
}

/**
 * Convert the raw strings from the dialog to the expected types for a radio configuration interface
 * @param raw the config as sent by the dialog
 * @param existing the radio's current config, if we're editing one
 */
function normalizeRadioConfig(raw: any, existing?: Cfg.Radio): Cfg.Radio {
    return {
        ...existing,
        name: String(raw.name ?? "").trim(),
        address: String(raw.address ?? "").trim(),
        port: parseInt(raw.port, 10),
        pan: Number(raw.pan) || 0,
        color: Cfg.parseCardColor(String(raw.color ?? "")),
        muted: existing?.muted ?? false,
    };
}

/**
 * Validate a radio config, checking for duplicate entries and valid config data
 * @param cfg the config to check
 * @param ignoreIdx index in radios[] to exclude from the duplicate checks (e.g. we're editing a radio)
 * @returns an error message, or null if the config is valid
 */
function validateRadioConfig(cfg: Cfg.Radio, ignoreIdx: number = -1): string | null {
    if (!cfg.name) return "Radio name can't be empty";
    if (!cfg.address) return "Daemon address can't be empty";
    if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) return `Invalid daemon port: ${cfg.port}`;
    if (cfg.color === undefined) return "Invalid radio color selected";
    if (radios.some((r, i) => i !== ignoreIdx && r.cfg.name === cfg.name)) {
        return `Radio with name ${cfg.name} already exists!`;
    }
    // A radio is a duplicate only if ANOTHER radio has the same address AND the same port
    if (radios.some((r, i) => i !== ignoreIdx && r.cfg.address === cfg.address && Number(r.cfg.port) === cfg.port)) {
        return `Radio at destination ${cfg.address}:${cfg.port} already exists!`;
    }
    return null;
}

/**
 * Handler for getting radio configurations from the radio config window
 */
window.electronAPI.saveRadioConfig((event, radioConfig: Cfg.Radio) => {
    // Debug print
    console.debug('Got new radio config from radio edit window!');
    console.debug(radioConfig);

    // Handle edit of an existing radio first
    if (editingRadioIdx >= 0)
    {
        // Store index locally and clear the editing radio index flag
        const idx = editingRadioIdx;
        editingRadioIdx = -1;

        // Get the radio object
        const radio = radios[idx];

        // Debug print
        console.info(`Updating radio at index ${idx}`);
        console.debug(radioConfig);

        // Normalize and validate
        const updatedCfg = normalizeRadioConfig(radioConfig, radio.cfg);
        const error = validateRadioConfig(updatedCfg, idx);

        // Check for validation errors
        if (error) {
            alert(error);
            return;
        }

        // If the radio is connected, disconnect before applying changes
        if (isRadioConnectionAlive(radio)) {
            disconnectRadio(idx);
        }

        // Update radio config in-place
        Object.assign(radio.cfg, updatedCfg);

        // Update edit table and card
        addRadioToEditTable(idx);
        updateRadioCard(idx);
    }
    // Otherwise, we're adding a new radio
    else
    {
        // Convert and validate
        const newConfig = normalizeRadioConfig(radioConfig);
        const error = validateRadioConfig(newConfig);
        if (error) {
            alert(error);
            return;
        }

        // Log
        console.log("Adding radio " + radioConfig.name);
        console.debug(newConfig);

        // Get the index for this new radio (will be at the end of the list)
        const newRadioIdx = radios.length;

        // Add to config object first
        config.radios.push(newConfig);

        // Add radio to the list
        radios.push({
            cfg: newConfig,
            handshakeComplete: false,
            envSeq: 0,
            elements: {
                idBase: `radio${newRadioIdx}`
            },
            // Initialize with the default status for now
            status: { ...initRadioStatus }
        });
        
        // Add the new radio card
        addRadioCard(newRadioIdx);

        // Update card
        updateRadioCard(newRadioIdx);

        // Update edit table
        addRadioToEditTable(newRadioIdx);
    }
    
    // Finally, save the config to disk
    saveConfig();
});

function stopClick(event, obj) {
    event.stopPropagation();
    event.preventDefault();
}

function updateRadioCard(idx) {
    // Get radio from radioList
    const radio = radios[idx];
    const radioCard = radio.elements.card;

    // Update radio name in card from status, or fallback to configured name
    radioCard.querySelector(".radio-name").innerHTML = radio.status.name || radio.cfg.name;
    radioCard.querySelector(".radio-name").setAttribute("title", radio.status ? radio.status.description : "");

    // Update color if changed
    if (!radioCard.classList.contains(radio.cfg.color))
    {
        // Get the current list of classes for the card
        const cardClasses = radioCard.classList;
        // Iterate over them until we find a valid color
        cardClasses.forEach((className) => {
            if (Cfg.parseCardColor(className) != undefined)
            {
                const oldColor = className
                console.debug(`Updating radio card color from ${oldColor} to ${radio.cfg.color}`);
                radioCard.classList.remove(oldColor);
                radioCard.classList.add(radio.cfg.color);
            }
        })
    }

    // Update pan from config (which in turn sets the actual audio pan from the onChanged event)
    radioCard.querySelector('.radio-pan').setAttribute('value', radios[idx].cfg.pan.toString());

    // Only update any status-related items if we have a status
    if (!radio.status) {
        console.debug("No radio status received yet");
        return;
    }

    // Limit zone & channel text to 27/18 characters
    // TODO: figure out dynamic scaling of channel/zone text so we don't have to do this
    if (radio.status.zoneName != null) {
        const shortZone = radio.status.zoneName.substring(0,28);
        radioCard.querySelector("#zone-text").innerHTML = shortZone;
    }
    if (radio.status.channelName != null) {
        const shortChan = radio.status.channelName.substring(0,19);
        radioCard.querySelector("#channel-text").innerHTML = shortChan;
    }
    
    // Remove all current status classes
    radioCard.classList.remove("transmitting");
    radioCard.classList.remove("receiving");
    radioCard.classList.remove("encrypted");
    radioCard.classList.remove("disconnected");

    // Update radio state
    switch (radio.status.state) {
        case RadioState.TRANSMITTING:
            radioCard.classList.add("transmitting");
            // Check audio meter state
            checkAudioMeterCallback();
            break;
        case RadioState.RECEIVING:
            radioCard.classList.add("receiving");
            // Check audio meter state
            checkAudioMeterCallback();
            break;
        case RadioState.ENCRYPTED:
            radioCard.classList.add("encrypted");
            checkAudioMeterCallback();
            break;
        case RadioState.DISCONNECTED:
            radioCard.classList.add("disconnected");
            break;
    }

    // Update Scan Icon
    const radioScanIcons = radioCard.querySelector('.scan-icons');
    radioScanIcons.classList.remove("scanning");
    radioScanIcons.classList.remove("priority");
    radioScanIcons.classList.remove("priority2");
    if (radio.status.scanState == ScanState.SCANNING) {
        switch (radio.status.priorityState) {
            case PriorityState.PRIORITY_2:
                radioScanIcons.classList.add("priority2")
                console.debug("Radio scanning, priority 2");
                break;
            case PriorityState.PRIORITY_1:
                radioScanIcons.classList.add("priority")
                console.debug("Radio scanning, priority 1");
                break;
            default:
                radioScanIcons.classList.add("scanning");
                console.debug("Radio scanning, no priority");
                break;
        }
        console.debug("Radio scanning")
    } else {
        console.debug("Radio not scanning");
    }

    // Update secure icon
    radioCard.querySelector('.secure-icon').classList.remove('secure');
    if (radio.status.secure)
    {
        radioCard.querySelector('.secure-icon').classList.add('secure');
    }
}

/**
 * Update the bottom control bar based on the selected radio
 */
function updateRadioControls() {
    var softkeyStates = [false, false, false, false, false, false];
    // Update if we have a selected radio
    if (selectedRadioIdx != null) {
        // Get the radio from the list
        const radio = radios[selectedRadioIdx];
        // If the radio is disconnected, don't enable the controls
        if (radio.status.state == RadioState.DISCONNECTED) { return; }
        // Enable softkeys
        document.querySelectorAll("#radio-controls .btn").forEach((elem) => elem.classList.remove("disabled"));
        // Get softkey text based on page index
        var curSoftkeyPage = radio.status.softkeys.slice(6*softkeyPage, 6+(6*softkeyPage));
        console.debug("Got current softkey page");
        console.debug(curSoftkeyPage);
        // Update softkeys on page
        curSoftkeyPage.forEach(function(softkey, index) {
            // Get text
            document.querySelector(`#softkey${index+1} .btn-text`).innerHTML = SoftkeyName[softkey.name].replace("SOFTKEY_", "");
            // Get state
            switch (softkey.state)
            {
                case SoftkeyState.SOFTKEY_ON:
                    document.querySelector(`#softkey${index+1}`).classList.add("pressed");
                    softkeyStates[index] = true;
                    break;
                case SoftkeyState.SOFTKEY_OFF:
                    document.querySelector(`#softkey${index+1}`).classList.remove("pressed");
                    break;
            }
        });
    // Clear if we don't
    } else {
        for (let i = 0; i < 6; i++) {
            document.querySelector(`#softkey${i+1} .btn-text`).innerHTML = "";
        }
        // Disable softkeys
        document.querySelectorAll("#radio-controls .btn").forEach((elem) => elem.classList.add("disabled"));
        document.querySelectorAll("#radio-controls .btn").forEach((elem) => elem.classList.remove("pressed"));
        // Disable alert button and hide bar
        hideAlertBar();
    }
    exUpdateSoftkeys(softkeyStates);
}

/**
 * Handles connect button click on radio card
 * @param idx the index of the radio in radios[]
 */
export function connectButton(idx: number) {
    // Get radio
    const radio = radios[idx];
    const connectIcon = radio.elements.card.querySelector(".icon-connect");
    console.trace(`${radio.cfg.name} connect button clicked`);
    // If the radio icon has the connecting or connected classes, disconnect
    if (connectIcon.classList.contains("connecting") || connectIcon.classList.contains("connected")) {
        disconnectRadio(idx);
    } else {
        connectRadio(idx);
    }
}

/***********************************************************************************

    Radio Backend Functions

***********************************************************************************/

/**
 * Prepare and send an envelope message 
 * @param idx the radio index in radios[]
 * @param payload the envelope payload to send
 */
function sendEnvelope(idx: number, payload: Partial<Envelope>): void {
    const radio = radios[idx];
    const env: Envelope = Envelope.fromPartial({
        envelopeSeq: radio.envSeq++,
        timestampUs: nowMicros(),
        ...payload
    });
    radio.connection.send(Envelope.encode(env).finish());
}

/**
 * Send a command to the specified radio
 * @param idx the index of the radio
 * @param command the command to send
 * @param softkey an optional softkey
 * @returns a promise that resolves once the command is sent
 */
async function sendRadioCommand(idx: number, command: RadioCommandType, softkey?: SoftkeyName): Promise<void> {
    // Register this command in our request tracker and get the async promise
    const { requestId, promise } = radios[idx].requests.register(command);
    // Send the command
    sendEnvelope(idx, { control: { radioCommand: { command, softkey, requestId } } } );
    // Return the promise
    return promise;
}

/**
 * Start radio PTT
 */
function startPtt(micActive) {
    if (!pttActive && selectedRadioIdx != null) {
        // Only send the TX command and unmute the mic if we're fully connected
        if (radios[selectedRadioIdx].handshakeComplete) {
            console.log("Starting PTT on " + radios[selectedRadioIdx].cfg.name);
            pttActive = true;

            // Clear any pending mic mute timeouts
            if (micMuteTimeout != null) {
                clearTimeout(micMuteTimeout);
                micMuteTimeout = null;
            }
            // Ensure mic is muted at start of TX
            muteMic();

            // Clear any pending stop TX timeouts
            if (alertStopTimeout)
            {
                console.debug("Clearing alert tone stop timeout due to PTT override");
                clearTimeout(alertStopTimeout)
                alertStopTimeout = null;
            }
            
            // Flag that we want the mic to unmute or not
            txUnmuteMic = micActive;

            // Start sending mic audio to the radio (don't do this all the time to save bandwidth)
            audio.inputChain.micCaptureManager?.addTarget(radios[selectedRadioIdx].cfg.name, {
                sendAudioFrame: (frame) => sendEnvelope(selectedRadioIdx, { audio: frame })
            });

            // Send the command
            sendRadioCommand(selectedRadioIdx, RadioCommandType.START_TX);
        }
    } else if (!pttActive && selectedRadioIdx == null) {
        pttActive = true;
        console.log("No radio selected, ignoring PTT");
        bonk();
    } else if (pttActive && alertTonesInProgress && !alertPttOverride) {
        alertPttOverride = true;
        console.warn("PTT overriding alert tone PTT timeout");
    }
}

/**
 * Stop radio PTT
 */
function stopPtt() {
    if (pttActive) {
        console.log("PTT released");
        pttActive = false;
        // Mute mic after mute delay
        micMuteTimeout = setTimeout(() => {
            // Clear the mute timeout
            micMuteTimeout = null;
            // Mute the mic
            muteMic();
        }, audio.micMuteDelay);
        // Send the stop command and stop audio if connected
        if ( selectedRadioIdx != null && radios[selectedRadioIdx].handshakeComplete) {
            audio.inputChain.micCaptureManager?.removeTarget(radios[selectedRadioIdx].cfg.name);
            sendRadioCommand(selectedRadioIdx, RadioCommandType.STOP_TX);
        }
    }
}

/**
 * Change channel on selected radio
 * @param {bool} down Whether to go down or not (heh)
 */
function changeChannel(down) {
    // Get radio
    if (!pttActive && selectedRadioIdx != null && radios[selectedRadioIdx].handshakeComplete) {
        if (down) {
            console.log("Changing channel down on " + radios[selectedRadioIdx].cfg.name);
            sendRadioCommand(selectedRadioIdx, RadioCommandType.CHAN_DOWN);
        } else {
            console.log("Changing channel up on " + radios[selectedRadioIdx].cfg.name);
            sendRadioCommand(selectedRadioIdx, RadioCommandType.CHAN_UP);
        }
    }
}

/**
 * Press a softkey on the selected radio
 * @param {int} idx softkey index
 */
function pressSoftkey(idx) {
    // convert the current softkey index to the softkey in the radio
    const pressedKey = radios[selectedRadioIdx].status.softkeys.slice(6*softkeyPage, 6+(6*softkeyPage))[idx-1];
    console.debug("Mapped pressed softkey to softkey:" + pressedKey.name);
    pressButton(pressedKey.name);
}

/**
 * Release a softkey on the selected radio
 * @param {int} idx softkey index
 */
function releaseSoftkey(idx) {
    const releasedKey = radios[selectedRadioIdx].status.softkeys.slice(6*softkeyPage, 6+(6*softkeyPage))[idx-1];
    console.debug("Mapped pressed softkey to softkey:" + releasedKey.name);
    releaseButton(releasedKey.name);
}

/**
 * Left arrow button decrements the softkey page
 */
function button_left() {
    if (config.audio.buttonSounds) {
        playSound("sound-click");
    }
    maxPages = Math.ceil(radios[selectedRadioIdx].status.softkeys.length / 6) - 1;
    if (softkeyPage == 0)
    {
        softkeyPage = maxPages;
    }
    else
    {
        softkeyPage--;
    }
    console.debug(`Moving to softkey page ${softkeyPage}`);
    updateRadioControls();
}

/**
 * Right arrow button increments the softkey page
 */
function button_right() {
    if (config.audio.buttonSounds) {
        playSound("sound-click");
    }
    maxPages = Math.ceil(radios[selectedRadioIdx].status.softkeys.length / 6) - 1;
    if (softkeyPage == maxPages)
    {
        softkeyPage = 0;
    }
    else
    {
        softkeyPage++;
    }
    console.debug(`Moving to softkey page ${softkeyPage}`);
    updateRadioControls();
}

/**
 * Send button commands to selected radio
 * @param {string} buttonName name of button
 */
function toggleButton(name: SoftkeyName) {
    if (!pttActive && selectedRadioIdx != null && radios[selectedRadioIdx].handshakeComplete) {
        console.log(`Sending button toggle: ${name}`);
        sendRadioCommand(selectedRadioIdx, RadioCommandType.BUTTON_TOGGLE, name);
    }
}

function pressButton(name: SoftkeyName) {
    // Only press button if we're not transmitting and have a radio selected that's finished handshaking
    if (!pttActive && selectedRadioIdx != null && radios[selectedRadioIdx].handshakeComplete) {
        // Press it
        console.log(`Sending button depress: ${name}`);
        sendRadioCommand(selectedRadioIdx, RadioCommandType.BUTTON_PRESS, name);
    }
    // Set a timeout to release the button in the event that something breaks
    stuckButtonTimeout = setTimeout(() => {
        console.debug(`Fallback button release handler for stuck button ${name}`);
        releaseButton(name);
    }, 1500);
}

function releaseButton(name: SoftkeyName) {
    if (!pttActive && selectedRadioIdx != null && radios[selectedRadioIdx].handshakeComplete) {
        // Clear timeout if running
        if (stuckButtonTimeout != null) {
            clearTimeout(stuckButtonTimeout);
            stuckButtonTimeout = null;
        }
        console.log(`Sending button release: ${name}`);
        sendRadioCommand(selectedRadioIdx, RadioCommandType.BUTTON_RELEASE, name);
    }
}

function toggleMute(idx) {
    // Check mute
    if (radios[idx].cfg.muted) {
        muteRadio(idx, false);
    } else {
        muteRadio(idx, true);
    }
}

function muteButton(idx: number) {
    // if the radio isn't connected, do nothing
    if (!isRadioConnectionAlive(radios[idx])) {
        console.debug(`Ignoring mute button for radio ${[radios[idx].cfg.name]}, not connected`);
        return;
    }
    // toggle mute
    toggleMute(idx);
}

function startDTMF(idx: number, number, digitTime, delayTime) {
    // Start PTT
    startPtt(false);
    // Dial (will wait for transmit active before dialing)
    dialNumber(idx, number, digitTime, delayTime);
}

/**
 * Waits for PTT to be active and then dials the number
 * @param {int} radioIdx index of the radio dialing (for re-enabling DTMF when done)
 * @param {string} number number to dial
 * @param {int} digitTime time to play each digit
 * @param {int} delayTime time between each digit
 * 
 * @returns {int} the total duration of the dial event
 */
function dialNumber(idx: number, number, digitTime, delayTime) {
    // Wait until we're transmitting
    if (radios[selectedRadioIdx].status.state != RadioState.TRANSMITTING) {
        console.debug("Waiting for radio to start transmitting");
        setTimeout(() => {
            dialNumber(idx, number, digitTime, delayTime);
        }, 50);
    } else {
        console.debug("Radio is now transmitting, dialing DTMF");
        // Flag we're doing DTMF
        dtmfInProgress = true;
        // Mute the mic
        muteMic();
        // initial delay before first tone is played
        const startTime = dtmfTiming.initialDelay;
        // Set a timeout for each digit
        for (let i = 0; i < number.length; i++) {
            const nextTime = startTime + ((digitTime + delayTime) * i);
            console.debug(`Scheduling digit ${number[i]} for time ${nextTime}`);
            sendDigit(number[i], digitTime, nextTime);
        }
        // Stop PTT after dialing
        setTimeout(() => {
            // Clear DTMF flag
            dtmfInProgress = false;
            // Stop PTT
            stopPtt();
        }, startTime + ((digitTime + delayTime) * number.length));
        // Re-enable DTMF keypad a little later
        setTimeout(()=> {
            enableDTMFKeypad(idx, true);
            clearDTMFDialpad(idx);
        }, startTime + ((digitTime + delayTime) * number.length));
    }
}

function startAlert(mode: AlertToneMode) {
    // Bonk if no radio is selected
    if (selectedRadioIdx == null) {
        bonk();
        return;
    }
    // Start PTT if we need to
    if (!pttActive) {
        startPtt(false);
        // Ensure mic doesn't unmute (should be covered by the above false but it gets weird sometimes)
        txUnmuteMic = false;
    }
    // if a previous alert tone PTT timeout is still active, clear it
    else if (alertStopTimeout) {
        clearTimeout(alertStopTimeout);
        alertStopTimeout = null;
    }
    // Otherwise, a normal PTT is already active so we've overridden it
    else {
        alertPttOverride = true;
    }
    // Flag that we're now in progress
    alertTonesInProgress = true;
    // Mute the mic
    muteMic();
    // Set and start tone gen
    audio.alert.mode = mode;
    // Wait for TX
    alertStartTimeout = setTimeout(() => {
        sendAlert()
    }, 50);
}

function sendAlert() {
    // Wait for TX
    if (radios[selectedRadioIdx].status.state != RadioState.TRANSMITTING) {
        console.debug("waiting for radio to start transmitting");
        alertStartTimeout = setTimeout(() => {
            sendAlert();
        }, 50);
    } else {
        // Ensure mic is muted
        muteMic();
        console.debug("Radio transmitting, starting alert tone");
        audio.alert.start();
        alertStartTimeout = null;
    }
}

function stopAlert() {
    // Do nothing if there aren't any alert tones in progress
    if (!alertTonesInProgress) {
        return;
    }
    // Cancel start timeout if pending
    if (alertStartTimeout != null)
    {
        console.debug("Cancelling alert tone start");
        clearTimeout(alertStartTimeout);
        alertStartTimeout = null;
        stopPtt();
    }
    // Normal tone end with TX voice tail 
    else
    {
        console.debug("Stopping alert tones");
        // Stop the tones
        audio.alert.stop();
        // Re-enable the mic
        unmuteMicAfter(audio.micUnmuteDelay + 100);
        // Only start the 5 second timer if we haven't been overridden
        if (!alertPttOverride) {
            // We wait 5 seconds after the release of the alert button before releasing PTT
            alertStopTimeout = setTimeout(() => {
                stopPtt();
                alertStopTimeout = null;
            }, 5000);
        } else {
            alertPttOverride = false;
        }
    }
    // Clear flag
    alertTonesInProgress = false;
}

/**
 * Returns true if the radio is connecting, open, or closing
 * @param radio the radio to query
 */
function isRadioConnectionAlive(radio: Radio): boolean {
    return radio.connection != null && radio.connection.readyState !== WebSocket.CLOSED;
}

/**
 * Returns true if a radio is receiving clear or encrypted traffic
 * @param {int} idx radio index
 * @returns bool
 */
function isRadioReceiving(idx: number) : boolean {
    const radio = radios[idx];
    if (!radio.status) { return false; }
    return (radio.status.state == RadioState.RECEIVING || radio.status.state == RadioState.ENCRYPTED);
}

/**
 * Returns true if a radio is receiving or transmitting
 * @param {int} idx radio index
 * @returns bool
 */
function isRadioActive(idx: number) : boolean {
    const radio = radios[idx];
    if (!radio.status) { return false; }
    return (radio.status.state == RadioState.RECEIVING || radio.status.state == RadioState.ENCRYPTED || radio.status.state == RadioState.TRANSMITTING);
}

/***********************************************************************************
    Global UI Functions
***********************************************************************************/

/**
 * Toggles the state of the sidebar menu
 */
function toggleMainMenu() {
    if (menuOpen) {
        document.querySelector("#sidebar-mainmenu").classList.add("sidebar-closed");
        document.querySelector("#btn-mainmenu").classList.remove("button-active");
        menuOpen = false;
    } else {
        document.querySelector("#sidebar-mainmenu").classList.remove("sidebar-closed");
        document.querySelector("#btn-mainmenu").classList.add("button-active");
        menuOpen = true;
    }
}

/**
 * Shows the specified popup and dims the main screen behind it
 * @param {string} id element ID of the popup to show
 */
function showConfigPopup(id: string) {
    console.debug(`Showing popup ${id}`);
    document.querySelector<HTMLDivElement>("#body-dimmer").style.display = '';
    document.querySelector<HTMLDivElement>(id).style.display = '';
}

/**
 * Close a popup window and undim the background
 * @param {HTMLElement} obj the object whose parent .popup window will be closed
 */
function closePopup(obj: HTMLElement | null) {
    // Close specific popup if specified
    if (obj) {
        obj.closest<HTMLDivElement>(".popup").style.display = 'none';
    }
    // Close all popups otherwise
    else {
        document.querySelectorAll<HTMLDivElement>(".popup").forEach((elem) => {elem.style.display = 'none'} );
    }
    document.querySelector<HTMLDivElement>("#body-dimmer").style.display = 'none';
}

/**
 * Update the clock based on the selected time format
 */
function updateClock() {
    if (!config) {return;}
    var timestr = "HH:mm:ss"
    if (config.clockFormat == Cfg.ClockFormat.Local) {
        var time = getTimeLocal(timestr);
        document.querySelector("#clock").innerHTML = time + " " + timeZone;
    } else if (config.clockFormat == Cfg.ClockFormat.UTC) {
        document.querySelector("#clock").innerHTML = getTimeUTC(timestr + " UTC");
    } else {
        console.error("Invalid time format!")
    }
}

function connectAllButton() {
    // Connect if button is red
    const navbarConnect = document.querySelector("#navbar-connect");
    if (navbarConnect.classList.contains("disconnected")) {
        radios.forEach((radio, index) => {
            // Start connecting to the radio, staggered 150ms each
            setTimeout(() => connectRadio(index), index * 150);
        });
    } else if (navbarConnect.classList.contains("connected")) {
        radios.forEach((radio, index) => {
            // Disconnect from each radio, staggered 50ms each
            setTimeout(() => disconnectRadio(index), index * 50);
        });
    }
    
}

/***********************************************************************************
    Global Backend Functions
***********************************************************************************/

/**
 * Returns UTC time string in given format
 * @param {string} formatString Time formatting string
 * @returns the formatted time string
 */
function getTimeUTC(formatString) {
    // Get UTC time
    var now = dayjs.utc();
    return now.format(formatString);
}

/**
 * Returns local time string in given format
 * @param {string} formatString Time formatting string
 * @returns the formatted local time string
 */
function getTimeLocal(formatString) {
    // Get local time
    var now = dayjs();
    return now.format(formatString);
}

/***********************************************************************************
    Config Reading/Writing to Json
***********************************************************************************/

async function readConfig() {

    // Read config via IPC
    const configObj = await window.electronAPI.readConfig();

    // Validate we got something
    if (configObj) {
        console.debug("Successfully read config from file");
    } else {
        console.error("Failed to read config from file, using defaults");
    }

    // Check if this is a recent config that has a version
    if (configObj.hasOwnProperty('version')) {
        // Ensure the version is current or older
        if (configObj.version <= config.version) {
            config = configObj as Cfg.Configuration;
            console.debug(`Loaded version ${config.version} config from file`);
            console.debug(config);
        } else {
            console.error(`Incompatible config version ${configObj.version} loaded! Using defaults`);
        }

        // Apply the loaded config
        applyConfig();
        
    // Otherwise, we try to load the legacy config file
    } else {
        console.warn("Non-versioned config loaded, attempting to convert to new format");
        
        // Populate top-level configs
        if (configObj.hasOwnProperty('Autoconnect')) {
            config.autoConnect = configObj.Autoconnect;
        }
        if (configObj.hasOwnProperty('ClockFormat')) {
            config.clockFormat = Cfg.ClockFormat[configObj.ClockFormat as string];
        }

        // Populate audio config
        if (configObj.hasOwnProperty('Audio')) {
            const audioObj = configObj.Audio;
            if (audioObj.hasOwnProperty('ButtonSounds')) {
                config.audio.buttonSounds = audioObj.ButtonSounds;
            }
            if (audioObj.hasOwnProperty('UnselectedVol')) {
                config.audio.unselectedVolume = audioObj.UnselectedVol;
            }
            if (audioObj.hasOwnProperty('ToneVolume')) {
                config.audio.toneVolume = audioObj.ToneVolume;
            }
            if (audioObj.hasOwnProperty('UseAGC')) {
                config.audio.useAGC = audioObj.UseAGC;
            }
        }

        // Populate radios from config
        if (configObj.hasOwnProperty('Radios')) {
            configObj.Radios.forEach(radio => {
                config.radios.push({
                    address: radio.address,
                    port: radio.port,
                    name: radio.name || "",
                    pan: radio.pan,
                    color: Cfg.parseCardColor(radio.color),
                    midiPttCC: radio.midiPttCC || null,
                    midiVolumeCC: radio.midiVolumeCC || null,
                    muted: radio.muted
                });
            });
            console.debug("Radio list initialized");
        }

        // Populate extension config
        if (configObj.hasOwnProperty('Extension')) {
            const extObj = configObj.Extension;
            if (extObj.hasOwnProperty('address')) {
                config.extension.address = extObj.address;
            }
            if (extObj.hasOwnProperty('port')) {
                config.extension.port = extObj.port;
            }
        }

        // Populate Peripheral Config
        if (configObj.hasOwnProperty('Peripherals')) {
            const periphObj = configObj.Peripherals;
            if (periphObj.hasOwnProperty('serialPort')) {
                config.peripherals.serial.port = periphObj.serialPort;
            }
            if (periphObj.hasOwnProperty('useCtsForPtt')) {
                if (periphObj.useCtsForPtt) {
                    config.peripherals.serial.pttLine = Cfg.SerialControlInput.CTS;
                    config.peripherals.serial.enabled = true;
                }
            }
        }

        // Populate Midi config
        if (configObj.hasOwnProperty('Midi')) {
            const midiObj = configObj.Midi;
            if (midiObj.hasOwnProperty("port")) {
                config.peripherals.midi.port = midiObj.port;
            }
            if (midiObj.hasOwnProperty("enabled")) {
                config.peripherals.midi.enabled = midiObj.enabled;
            }
            if (midiObj.hasOwnProperty("ccs")) {
                if (midiObj.ccs.hasOwnProperty('masterPtt')) {
                    config.peripherals.midi.masterPtt = {
                        channel: midiObj.ccs.masterPtt.chan,
                        number: midiObj.ccs.masterPtt.num
                    }
                }
                if (midiObj.ccs.hasOwnProperty('masterVol')) {
                    config.peripherals.midi.masterVol = {
                        channel: midiObj.ccs.masterVol.chan,
                        number: midiObj.ccs.masterVol.num
                    }
                }
            }
        }

        console.warn("Parsed old config format");
        console.debug(config);

        // Apply the loaded config
        applyConfig();

        // Warn the user that they need to save the config to apply the conversion
        alert("Old config format loaded, please save the current configuration to update your config file");
    }
}

function applyConfig() {
    console.debug("Applying config");
    console.debug(config);

    // Populate the config UI checkboxes
    document.querySelector<HTMLInputElement>("#daemon-autoconnect").checked = config.autoConnect;
    document.querySelector<HTMLSelectElement>("#client-timeformat").value = config.clockFormat;
    document.querySelector<HTMLInputElement>("#client-rxagc").checked = config.audio.useAGC;
    document.querySelector<HTMLSelectElement>("#unselected-vol").value = config.audio.unselectedVolume.toString();
    document.querySelector<HTMLSelectElement>("#tone-vol").value = config.audio.toneVolume.toString();
    document.querySelector<HTMLInputElement>("#extension-address").value = config.extension?.address;
    document.querySelector<HTMLInputElement>("#extension-port").value = config.extension.port?.toString();
    
    // Set the volumes of the sounds
    setSoundsVolume(dbToGain(config.audio.toneVolume));

    // Try to open midi port if enabled
    if (config.peripherals.midi.enabled) {
        window.electronAPI.openMidiPort(config.peripherals.midi.port);
    }
    
    // Initialize master radio array
    config.radios.forEach( (radio, idx) => {
        radios.push({
            cfg: radio,
            handshakeComplete: false,
            envSeq: 0,
            elements: {
                idBase: `radio${idx}`
            },
            status: {
                name: radio.name,
                ...initRadioStatus
            }
        });
    });

    // Populate radio cards
    populateRadios();

    // If autoconnect is specified, autoconnect!
    if (config.autoConnect) {
        connectAllButton();
    }
}

async function saveConfig() {

    // Store client config values into our config object
    const clockFormat = document.querySelector<HTMLInputElement>("#client-timeformat").value;
    const useAgc = document.querySelector<HTMLInputElement>("#client-rxagc").checked;
    const unselectedVol = parseFloat(document.querySelector<HTMLSelectElement>("#unselected-vol").value);
    const toneVol = parseFloat(document.querySelector<HTMLSelectElement>("#tone-vol").value);
    config.clockFormat = clockFormat as Cfg.ClockFormat;
    config.audio.useAGC = useAgc;
    config.audio.unselectedVolume = unselectedVol;
    config.audio.toneVolume = toneVol;

    // Store extension config values
    const extensionAddress = document.querySelector<HTMLInputElement>("#extension-address").value;
    const extensionPort = parseInt(document.querySelector<HTMLInputElement>("#extension-port").value);
    config.extension.address = extensionAddress;
    config.extension.port = extensionPort;

    // Update tone audio gains
    setSoundsVolume(dbToGain(config.audio.toneVolume));

    // Update radio audio
    if (audio.context) {
        updateRadioAudio();
    }

    const result = await window.electronAPI.saveConfig(JSON.stringify(config, null, 4));

    if (result != true)
    {
        alert("Failed to save config: " + result);
    }
}

/***********************************************************************************
    Audio Handling Functions
***********************************************************************************/

function createAudioSource(idx: number): void {
    // Get radio
    const radio = radios[idx];
    
    // Log
    console.log(`[${radio.cfg.name}]: Creating new audio source`);
    
    // Create audio source from the track and put it in an object with a local gain node
    var newSource : RadioAudioSource = {
        filterNode: audio.context.createBiquadFilter(),
        agcNode: audio.context.createDynamicsCompressor(),
        makeupNode: audio.context.createGain(),
        gainNode: audio.context.createGain(),
        muteNode: audio.context.createGain(),
        panNode: audio.context.createStereoPanner(),
        analyzerNode: audio.context.createAnalyser(),
        leftSpkr: true,
        rightSpkr: true,
        analyzerData: null,
    }

    // Setup lowpass filter
    newSource.filterNode.type = 'lowpass'
    newSource.filterNode.frequency.setValueAtTime(audio.lowpassCutoff, audio.context.currentTime);

    // Setup AGC node
    newSource.agcNode.knee.setValueAtTime(audio.outputChain.agc.knee, audio.context.currentTime);
    newSource.agcNode.ratio.setValueAtTime(audio.outputChain.agc.ratio, audio.context.currentTime);
    newSource.agcNode.attack.setValueAtTime(audio.outputChain.agc.attack, audio.context.currentTime);
    newSource.agcNode.release.setValueAtTime(audio.outputChain.agc.release, audio.context.currentTime);

    // Set current pan setting
    const newPan = Number(radio.elements.card.querySelector<HTMLInputElement>(".radio-pan").value);
    newSource.panNode.pan.setValueAtTime(newPan, audio.context.currentTime);

    // Set up the analyzer data array
    newSource.analyzerData = new Float32Array(newSource.analyzerNode.fftSize);

    // Connect all the nodes
    newSource.filterNode.connect(newSource.agcNode);
    newSource.agcNode.connect(newSource.makeupNode);
    newSource.makeupNode.connect(newSource.muteNode);
    newSource.makeupNode.connect(newSource.analyzerNode);
    newSource.muteNode.connect(newSource.gainNode);
    newSource.gainNode.connect(newSource.panNode);
    newSource.panNode.connect(audio.outputChain.volume);

    // Add to list of radio streams
    radio.audioSource = newSource;
}

/**
 * Queries the specified type of media device
 * @param {string} type type of device to find ('audioinput', 'audiooutput', or 'videoinput')
 * @param {function} callback callback to pass the filtered list of devices once retreived
 */
async function queryDeviceType(type) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(device => device.kind === type)
}

/** 
* Checks for browser compatibility and sets up audio devices
* @return {bool} True on success
*/
async function startAudioDevices(): Promise<void> {
    // Create audio context
    audio.context = new AudioContext({ sampleRate: 48000 });
    console.log("Created audio context");

    // Load audio worklets
    await audio.context.audioWorklet.addModule("worklets/PlaybackProcessor.js");
    await audio.context.audioWorklet.addModule("worklets/CaptureProcessor.js");

    // Create analyzer node for volume meter under volume slider
    audio.outputChain.analyzer = audio.context.createAnalyser();
    audio.outputChain.analyzerData = new Float32Array(audio.outputChain.analyzer.fftSize);

    // Create gain node for output volume and connect it to the default output device
    audio.outputChain.volume = audio.context.createGain();
    const outputVol = Number(document.querySelector<HTMLInputElement>("#console-volume").value);
    audio.outputChain.volume.gain.value = Math.pow(outputVol / 100, 2);
    audio.outputChain.volume.connect(audio.context.destination);

    // Start audio input
    console.log("Running initial microphone setup");
    try {
        // Get the mic stream
        const stream = await navigator.mediaDevices.getUserMedia(userMediaSettings);
        // Set up mic meter dependecies
        audio.inputChain.micStream = audio.context.createMediaStreamSource(stream);
        // Add handler for when the mic stream ends
        audio.inputChain.micStream.addEventListener("inactive", (event) => {
            console.warn("Mic input stream ended!");
            restartMicStream();
        });
        audio.inputChain.analyzer = audio.context.createAnalyser();
        audio.inputChain.analyzerData = new Float32Array(audio.inputChain.analyzer.fftSize);
        // Create a mic gain for muting the mic when we're not talking
        audio.inputChain.volume = audio.context.createGain();
        muteMic();
        // Connect input mic stream to gain, and gain to destination and analyzer
        audio.inputChain.micStream.connect(audio.inputChain.volume);
        audio.inputChain.volume.connect(audio.inputChain.analyzer);
        // Set up mic capture manager and connect to the mic analyzer (so we get both mic audio and tones)
        audio.inputChain.micCaptureManager = new MicCaptureManager(audio.context, audio.inputChain.analyzer);
        // Setup DTMF generator once we have our input audio nodes
        audio.dtmf = new DtmfGenerator(audio.context);
        // Setup Alert Tone generator
        audio.alert = new AlertToneGenerator(audio.context);
        // Connect DTMF to output chain for sidetone and input analyzer for mic chain
        audio.dtmf.connect(audio.outputChain.volume);
        audio.dtmf.connect(audio.inputChain.analyzer);
        // Same for alert tones
        audio.alert.connect(audio.outputChain.volume);
        audio.alert.connect(audio.inputChain.analyzer);
        // We are now running
        audio.running = true;
        // Periodic log for latency reporting
        setInterval(reportRxLatency, RX_LATENCY_REPORT_INTERVAL_MS);
    }
    catch (e) {
        alert("Error capturing microphone device");
    }

    // Enable volume slider
    document.querySelector("#console-volume").removeAttribute("disabled");
}

/**
 * Query and report audio latency statistics for each connected radio
 */
function reportRxLatency(): void {
    radios.forEach((radio) => {
        if (!radio.audioReceiver || !radio.handshakeComplete) { return; }
        console.debug(`[${radio.cfg.name}] ${radio.audioReceiver.getLatencyReport()}`);
    });
}

/**
 * Returns true if either DTMF or alert tones are in progress
 */
function tonesInProgress(): boolean {
    return alertTonesInProgress || dtmfInProgress;
}

/**
 * Cancel a pending mic unmute
 */
function cancelPendingMicUnmute(): void {
    if (micUnmuteTimeout != null) {
        clearTimeout(micUnmuteTimeout);
        micUnmuteTimeout = null;
    }
}

/**
 * Mute the mic and cancel any pending mic unmutes
 */
function muteMic() {
    console.log("Muting mic");
    // Cancel any pending unmutes
    cancelPendingMicUnmute();
    // Mute the mic
    audio.inputChain.volume.gain.value = 0;
}

/**
 * Unmute the mic (assuming no tones are in progress)
 */
function unmuteMic() {
    // Never unmute if we're running tones or not actually transmitting
    if (tonesInProgress() || !pttActive) {
        console.debug(`Not unmuting mic (${tonesInProgress() ? 'tones in progress' : 'ptt not active'})`);
        return;
    }
    console.log("Unmuting mic");
    audio.inputChain.volume.gain.value = 1;
}

/**
 * Unmute the mic and cancel any other pending unmutes
 * @param delayMs the delay in ms to wait before unmuting
 */
function unmuteMicAfter(delayMs: number): void {
    cancelPendingMicUnmute();
    micUnmuteTimeout = setTimeout(() => {
        micUnmuteTimeout = null;
        unmuteMic();
    }, delayMs);
}

/**
 * Restart the mic stream and reconnect to our chain
 */
function restartMicStream() {
    console.warn("Restarting mic input stream...");
    // Re-get user media
    navigator.mediaDevices.getUserMedia(userMediaSettings).then( function(stream) {
        // Recreate the input stream
        audio.inputChain.micStream = audio.context.createMediaStreamSource(stream);
        // Add handler for when the mic stream ends
        audio.inputChain.micStream.addEventListener("inactive", (event) => {
            console.warn("Mic input stream ended!");
            restartMicStream();
        });
        // Reconnect the audio input stream
        audio.inputChain.micStream.connect(audio.inputChain.volume);
    });
}

/**
 * Updates audio meters based on current data. Only called after both mic & speaker are set up and running (otherwise errors)
 */
function audioMeterCallback() {
    // Stop if we're told to
    if (!audio_playing) {
        return;
    }

    // Update meters
    radios.forEach((radio, idx) => {
        // Ignore radios with no connected audio
        if (radios[idx].audioSource == null) {
            if (radios[idx].elements.rxBar.style.width != "0") {
                radios[idx].elements.rxBar.style.width = "0";
            }
            return
        }
        // Ignore radio that isn't receiving (checking for the class compensates for the rx delay)
        if (!isRadioReceiving(idx)) {
            if (radios[idx].elements.rxBar.style.width != "0") {
                radios[idx].elements.rxBar.style.width = "0";
            }
            return
        }
        // Get data
        radios[idx].audioSource.analyzerNode.getFloatTimeDomainData(radios[idx].audioSource.analyzerData);
        // Process into average amplitude
        var sumSquares = 0.0;
        for (const amplitude of radios[idx].audioSource.analyzerData) { sumSquares += (amplitude * amplitude); }
        // We just scale this summed squared value by a constant to avoid actually doing an RMS calculation every single frame
        const newPct = Math.round(Math.sqrt(sumSquares / radios[idx].audioSource.analyzerData.length) * 300);
        radios[idx].elements.rxBar.style.width = newPct.toString();
    });

    // Input meter (only show when PTT)
    if (selectedRadioIdx != null && selectedRadioIdx >= 0) {
        if (pttActive) {
            // Get data from mic
            audio.inputChain.analyzer.getFloatTimeDomainData(audio.inputChain.analyzerData);
            var sumSquares = 0.0;
            for (const amplitude of audio.inputChain.analyzerData) { sumSquares += amplitude * amplitude; }
            const newPct = Math.round(Math.sqrt(sumSquares / audio.inputChain.analyzerData.length) * 300);
            // Apply to selected radio only
            radios[selectedRadioIdx].elements.txBar.style.width = newPct.toString();
        } else {
            radios[selectedRadioIdx].elements.txBar.style.width = "0";
        }
    }

    // Request next frame
    window.requestAnimationFrame(audioMeterCallback);
}

function checkAudioMeterCallback()
{
    // Get the overall "audio doing something" status (we check classes instead of actual statuses to account for the latency delays)
    console.debug("Checking if any radio's audio is active");
    var audio_active = false;
    radios.forEach((radio, idx) => {
        if (isRadioActive(idx))
        {
            console.debug(`${radio.cfg.name} audio active`);
            audio_active = true;
        }
    });
    // If audio was active and isn't any longer, stop things
    if (audio_playing && !audio_active) {
        console.debug("Stopping audio meter callback, all radios idle");
        audio_playing = false;
        zeroAudioMeters();
    // If audio wasn't active and now is, start up the animation callback again
    } else if (!audio_playing && audio_active) {
        console.debug("Starting audio meter callback, radio is active");
        audio_playing = true;
        window.requestAnimationFrame(audioMeterCallback);
    }
}

/**
 * Set all audio meters on all radio cards to zero
 */
function zeroAudioMeters()
{
    radios.forEach((radio, idx) => {
        radios[idx].elements.rxBar.style.width = "0";
        radios[idx].elements.txBar.style.width = "0";
    });
}

/**
 *  Change volume of console based on slider
 */
function volumeSlider() {
    // Convert 0-100 to 0-1 for multiplication with audio, using an inverse-square curve for better "logarithmic" volume
    const newVol = Math.pow(parseFloat(document.querySelector<HTMLInputElement>("#console-volume").value) / 100, 2);
    // Set gain node to new value if it exists
    if (audio.outputChain.volume != null)
    {
        audio.outputChain.volume.gain.value = newVol;
    }
    setSoundsVolume(newVol);
}

/**
 * Changes the value of the volume slider, which will then update the console volume through the slider callback
 * @param {int} increment 
 */
function changeVolume(increment: number) {
    var newVal = parseFloat(document.querySelector<HTMLInputElement>("#console-volume").value) + increment;
    if (newVal < 0) { newVal = 0} else if (newVal > 100) { newVal = 100 }
    document.querySelector<HTMLInputElement>("#console-volume").value = newVal.toString();
    volumeSlider();
}

/**
 * Changes the master console volume
 * @param {float} level volume level from 0 to 1
 */
function setVolume(level)
{
    // Range clamping
    if (level < 0)
    {
        level = 0;
    }
    else if (level > 1)
    {
        level = 1;
    }
    // Set volume
    document.querySelector<HTMLInputElement>("#console-volume").value = Math.round(level * 100).toString();
    // Trigger update
    volumeSlider();
}

/**
 * Play an HTML-embedded sound object
 * @param {string} soundId id of the HTML embed object
 */
function playSound(soundId) {
    // Get embedded element
    const sndSource = document.getElementById(soundId);
    // If not null, create a new object and play it (this lets us play the same sound more than once simultaneously)
    if (sndSource)
    {
        var snd = new Audio();
        //snd.type = sndSource.getAttribute('type');
        snd.src = sndSource.getAttribute('src');
        snd.play();
    }
}

/**
 * Set the volume of all sounds
 * @param volume volume from 0 to 1
 */
function setSoundsVolume(volume: number) {
    document.querySelectorAll<HTMLAudioElement>(".ui-audio").forEach((sound) => {
        sound.volume = volume;
    })
}

/**
 * Play the error sound
 */
function bonk() {
    playSound("sound-error");
}

/**
 * Updates the audio parameters for each radio audio source based on current config and selected radio
 */
 function updateRadioAudio() {
    console.debug("Updating radio sound parameters");
    radios.forEach(function(radio, idx) {
        // Ignore if audio not connected
        if (radios[idx].audioSource == null) {
            console.debug(`  - Audio not connected for radio ${radios[idx].cfg.name}, skipping`);
            return;
        }
        if (idx == selectedRadioIdx) {
            console.debug(`  - Radio ${radios[idx].cfg.name} is selected. Setting gain to 1`);
            radios[idx].audioSource.gainNode.gain.setValueAtTime(1, audio.context.currentTime);
        } else {
            console.debug(`  - Radio ${radios[idx].cfg.name} is unselected. Setting gain to ${config.audio.unselectedVolume}`);
            radios[idx].audioSource.gainNode.gain.setValueAtTime(dbToGain(config.audio.unselectedVolume), audio.context.currentTime);
        }
        // Set AGC based on user setting
        if (config.audio.useAGC) {
            console.log(`  - Enabling AGC for radio ${radios[idx].cfg.name}`);
            radios[idx].audioSource.agcNode.threshold.setValueAtTime(audio.outputChain.agc.threshold, audio.context.currentTime);
            radios[idx].audioSource.makeupNode.gain.setValueAtTime(audio.outputChain.agc.makeup, audio.context.currentTime);
        } else {
            console.log(`  - Byassing AGC for radio ${radios[idx].cfg.name}`);
            radios[idx].audioSource.agcNode.threshold.setValueAtTime(0, audio.context.currentTime);
            radios[idx].audioSource.makeupNode.gain.setValueAtTime(1.0, audio.context.currentTime);
        }
    });
}

/**
 * Mutes the radio's audio at the given radio index
 * @param {int} idx index of the radio in radios[]
 * @param {bool} mute whether to mute or not
 */
function muteRadio(idx, mute) {
    // Get radio
    const radio = radios[idx];
    // Cancel any pending status-based mutes
    clearPendingMute(radio);
    // Handle mute/unmute
    if (mute) {
        console.info(`Muting radio ${radio.cfg.name}`);
        // Set audio node
        radios[idx].audioSource.muteNode.gain.setValueAtTime(0, audio.context.currentTime);
        // Set icon
        radio.elements.card.querySelector(".icon-mute").classList.add("muted");
        radio.elements.card.querySelector(".icon-mute").setAttribute("name", "volume-mute-sharp");
        // Set state
        radios[idx].cfg.muted = true;
    } else {
        console.info(`Unmuting radio ${idx}`);
        // Set audio node
        radios[idx].audioSource.muteNode.gain.setValueAtTime(1, audio.context.currentTime);
        // Set icon
        radio.elements.card.querySelector(".icon-mute").classList.remove('muted');
        radio.elements.card.querySelector(".icon-mute").setAttribute("name", "volume-high-sharp");
        // Set state
        radios[idx].cfg.muted = false;
    }
}

/**
 * Clear any pending status-based mute timeouts for the given radio
 * @param radio the radio to clear mute timeouts on
 */
function clearPendingMute(radio: Radio) {
    if (radio.pendingMuteTimeout) {
        clearTimeout(radio.pendingMuteTimeout);
        radio.pendingMuteTimeout = undefined;
    }
}

/**
 * Various audio updates for the specified radio
 */
function updateAudio(idx) {
    const radio = radios[idx];
    console.debug(`[${radio.cfg.name}]: Updating audio settings`);
    
    // Do nothing if audio sources aren't connected
    if (radio.audioSource == null) { 
        console.debug(`  - Audio sources not connected, skipping`);
        return;
    }
    
    // Check if we're receiving
    const receiving = radio.status?.state === RadioState.RECEIVING || radio.status?.state === RadioState.ENCRYPTED;

    // If we're muted by the user, mute right away
    if (radio.cfg.muted) {
        clearPendingMute(radio);
        console.debug(` - Force-muting radio ${radio.cfg.name}`);
        radio.audioSource.muteNode.gain.setValueAtTime(0, audio.context.currentTime);
    } 
    // If we're not receiving and the audio is not already muted, mute after an audio delay
    else if (!receiving && radio.audioSource.muteNode.gain.value != 0) {
        // Get the estimated sample delay
        const estimatedDelay = (radio.audioReceiver?.getEstimatedAudioBufferMs() ?? audio.rxMuteDelay) + 25;
        // Log
        console.debug(`  - Scheduling mute for radio ${radio.cfg.name} in ${Math.round(estimatedDelay)} ms`);
        // Schedule the mute
        radio.pendingMuteTimeout = setTimeout(() => {
            radio.pendingMuteTimeout = undefined;
            radio.audioSource.muteNode.gain.setValueAtTime(0, audio.context.currentTime);
        }, estimatedDelay);
    }
    // Unmute immediately otherwise
    else {
        clearPendingMute(radio);
        console.debug(`  - Unmuting audio for radio ${radio.cfg.name}`);
        radio.audioSource.muteNode.gain.setValueAtTime(1, audio.context.currentTime);
    }
}

/**
 * Shows or hides the pan dropdown
 * @param {event} event 
 * @param {object} obj 
 */
function showPanMenu(event: MouseEvent) {
    const radioCard = (event.currentTarget as HTMLElement).closest(".radio-card");
    if (radioCard.classList.contains("disconnected")) {
        console.debug("Radio disconnected, not showing pan menu");
    } else {
        radioCard.querySelector(".panning-dropdown").classList.toggle("closed");
    }
    event.stopPropagation();
}

/**
 * Shows or hides the dtmf dropdown
 * @param {event} event 
 * @param {object} obj 
 */
 function showDTMFMenu(event: MouseEvent) {
    const radioCard = (event.currentTarget as HTMLElement).closest(".radio-card");
    if (radioCard.classList.contains("disconnected")) {
        console.debug("Radio disconnected, not showing dtmf menu");
    } else {
        radioCard.querySelector(".dtmf-dropdown").classList.toggle("closed");
        radioCard.querySelector(".dtmf-dialpad").classList.toggle("closed");
    }
    event.stopPropagation();
}

function closeAllDropdownMenus() {
    document.querySelectorAll(".panning-dropdown").forEach((elem) => {
        elem.classList.add("closed");
    });
    document.querySelectorAll(".dtmf-dropdown").forEach((elem) => {
        elem.classList.add("closed");
    });
    document.querySelectorAll(".dtmf-dialpad").forEach((elem) => {
        elem.classList.add("closed");
    });
}

/**
 * Update the speaker pan for a radio (called by the slider value change)
 * @param {event} event the calling event
 * @param {object} obj the calling html object
 */
function changePan(event: MouseEvent) {
    // Prevent from selecting the card
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    // Get target
    const target = event.currentTarget as HTMLInputElement;
    // Get new value
    const newPan = Number(target.value);
    // Get radio index
    const idx = parseInt(target.closest('.radio-card').getAttribute("data-radio-idx"));
    // Get radio
    const radio = radios[idx];
    // Debug log
    console.debug(`[${radio.cfg.name}]: Setting new pan value ${newPan}`);
    // Set pan in config and on pan node
    radio.cfg.pan = newPan;
    radio.audioSource.panNode.pan.setValueAtTime(newPan, audio.context.currentTime);
}

/**
 * Center the pan for a radio (fired by slider doubleclick)
 * @param {event} event the calling button event 
 * @param {object} obj the calling html object
 */
function centerPan(event: MouseEvent) {
    // Prevent from selecting the card
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    // Get target
    const target = event.currentTarget as HTMLInputElement;
    // Update slider value
    target.value = "0";
    // Get radio index
    const idx = parseInt(target.closest('.radio-card').getAttribute("data-radio-idx"));
    // Get radio
    const radio = radios[idx];
    // Update pan
    console.debug(`[${radio.cfg.name}]: Resetting pan value`);
    radio.cfg.pan = 0;
    radio.audioSource?.panNode.pan.setValueAtTime(0, audio.context.currentTime);
}

function dtmfPressed(event, obj) {
    // Make sure it's a valid cell
    const cell = event.target.closest('td');
    if (!cell) {
        console.log("No cell clicked");
        return;
    }
    // Get dialpad object
    const digitTable = obj.closest('.dtmf-table');
    // Don't do anything if the table is disabled
    if (digitTable.getAttribute('disabled')) {
        console.log("DTMF keypad is disabled");
        stopClick(event, obj);
        return;
    }
    // Get the dtmf dialpad span
    const dialpad = obj.closest('.button-stack').querySelector('.dtmf-digits');
    // Get digit number
    const digit = cell.innerHTML;
    // Get index of the radio this DTMF panel is for
    const radioIdx = parseInt(obj.closest('.radio-card').getAttribute("data-radio-idx"));
    // Log
    console.debug(`Clicked dtmf ${digit}`);
    // Handle clear or call
    if (digit.includes("call-sharp")) {
        // Get number to dial
        const digits = dialpad.innerHTML;
        // Do nothing if no digits
        if (digits.length < 1) {
            return;
        }
        // Disable keypad
        enableDTMFKeypad(radioIdx, false);
        // switch focus to radio if it's not already
        deselectRadios();
        selectRadio(radioIdx);
        // Dial
        startDTMF(radioIdx, digits, dtmfTiming.digitDuration, dtmfTiming.digitDelay);
    } else if (digit.includes("trash-sharp")) {
        // Clear the dialpad
        dialpad.innerHTML = "";
    } else {
        // Only add digits if we're under 10
        console.debug("Adding digit to dialpad");
        if (dialpad.innerHTML.length < 10) {
            dialpad.innerHTML += digit;
        }
    }
    stopClick(event, obj);
}

/**
 * Enable or disable the DTMF keypad for a radio
 * @param idx the radio index in radios[]
 * @param enabled whether the keypad should be enabled or disabled
 */
function enableDTMFKeypad(idx: number, enabled: boolean) {
    // Get element
    const digitTable = radios[idx].elements.card.querySelector('.dtmf-table');
    // Disable
    if (enabled) {
        console.debug("Re-enabling DTMF");
        digitTable.removeAttribute('disabled');
    } else {
        console.debug("Disabling DTMF");
        digitTable.setAttribute('disabled', '');
    }
}

function clearDTMFDialpad(radioId) {
    // Get elements
    const radioCard = document.querySelector(`#${radioId}`);
    const dialpad = radioCard.querySelector('.dtmf-digits');
    dialpad.innerHTML = "";
}

/***********************************************************************************
    Console Alert Tone Functions
***********************************************************************************/

/**
 * Show/Hide the alert bar
 */
function alertBar() {
    // Make sure button is not disabled
    if (document.getElementById("alert-bar-icon").classList.contains("disabled")) {
        return;
    }
    // Get the bar
    const bar = document.getElementById("alert-bar");
    if (bar.classList.contains("hidden")) {
        bar.classList.remove("hidden");
    } else {
        bar.classList.add("hidden");
    }
}

function hideAlertBar() {
    document.getElementById("alert-bar").classList.add("hidden");
}

/***********************************************************************************
    DTMF Functions
    Mostly lifted from the example here:
    https://codepen.io/edball/pen/EVMaVN
***********************************************************************************/

/**
 * Starts the DTMF generator for the specified digit and duration
 * @param {char} digit digit to send (0-9, A-D, # or *)
 * @param {int} duration duration to play digit in ms
 * @param {int} delay time to start playing the tone
 */
function sendDigit(digit, duration, delay) {
    const fPair = dtmfFrequencies[digit];
    if (!audio.dtmf.active) {
        setTimeout(() => {
            console.debug(`Starting digit ${digit}: ${fPair.f1}, ${fPair.f2}`);
            audio.dtmf.freq1 = fPair.f1;
            audio.dtmf.freq2 = fPair.f2;
            audio.dtmf.start();
        }, delay)
        setTimeout(() => {
            console.debug(`Stopping digit ${digit}`);
            audio.dtmf.stop();
        }, duration + delay);
    }
}

/***********************************************************************************
    Websocket Client Functions
***********************************************************************************/

let audioStartupPromise: Promise<void> | null = null;

/**
 * Ensure audio devices are started and ready
 * @returns A promise that resolves once audio devices are ready
 */
function ensureAudioStarted() : Promise<void> {
    if (!audioStartupPromise) {
        audioStartupPromise = startAudioDevices();
    }
    return audioStartupPromise;
}

/**
 * Create websocket connection to radio and wait for it to connect
 * @param {int} idx index of radio in radios[]
 */
async function connectRadio(idx: number): Promise<void> {
    // Get the radio
    const radio = radios[idx];

    // Log
    console.info(`Connecting to radio ${radio.cfg.name}`);
    
    // Update radio connection icon
    radio.elements.card.querySelector(".icon-connect").classList.remove("disconnected");
    radio.elements.card.querySelector(".icon-connect").classList.add("connecting");
    radio.elements.card.querySelector(".icon-connect").parentElement.setAttribute("title", "Connecting to daemon");
    
    // Wait for audio context if it's not already set up
    await ensureAudioStarted();

    // Set up the radio
    radio.requests = new RequestTracker();
    radio.envSeq = 0;
    radio.handshakeComplete = false;
    radio.connection = new WebSocket(`ws://${radio.cfg.address}:${radio.cfg.port}`);
    radio.connection.binaryType = "arraybuffer";

    // Bind websocket callbacks
    radio.connection.onopen = () => console.log(`[${radio.cfg.name}]: Connection open, waiting for Hello`);
    radio.connection.onmessage = (event) => handleEnvelope(idx, event);
    radio.connection.onclose = (event) => handleSocketClose(event, idx);
    radio.connection.onerror = (event) => handleSocketError(event, idx);
}

/**
 * Disconnect from the websocket server and close the audio handler
 * @param {int} idx radio index in radios[]
 */
function disconnectRadio(idx: number) : void {
    console.info(`Disconnecting from ${radios[idx].cfg.name}`);
    // Set state
    radios[idx].status.state = RadioState.DISCONNECTING;
    // Close the connection
    try {
        radios[idx].connection?.close();
    } catch (e) {
        console.error(`[${radios[idx].cfg.name}] error closing websocket connection`, e);
    }
    // Close the audio receiver
    try {
        radios[idx].audioReceiver?.close();
    } catch (e) {
        console.error(`[${radios[idx].cfg.name}] error closing audio receiver`, e);
    }
    // Set state
    radios[idx].status.state = RadioState.DISCONNECTED
    // If there are no radios connected, set the top button to red
    if (!radios.some((radio) => radio.status?.state != RadioState.DISCONNECTED)) {
        const navbarConnect = document.querySelector("#navbar-connect");
        navbarConnect.classList.remove("connected");
        navbarConnect.classList.add("disconnected");
    }
}

/**
 * Fires when the radio is fully connected
 * @param idx radio index in list
 */
function radioConnected(idx) {
    // Get elements
    const radio = radios[idx];
    const connectIcon = radio.elements.card.querySelector(".icon-connect");
    // UI update
    connectIcon.classList.remove("disconnected");
    connectIcon.classList.remove("connecting");
    connectIcon.classList.add("connected");
    connectIcon.parentElement.setAttribute("title", "Connected to radio daemon");
    // Update master connect/disconnect button if no more radios are connected
    document.querySelector(`#navbar-connect`).classList.remove('disconnected');
    document.querySelector(`#navbar-connect`).classList.add('connected');
    // Open serial port, if configured
    if (config.peripherals.serial.enabled && config.peripherals.serial.port)
    {
        window.electronAPI.openSerialPort(config.peripherals.serial.port);
    }
}

/**
 * Fires when the radio is fully disconnected
 * @param idx radio index in list
 */
function radioDisconnected(idx) {
    // Get elements
    const radio = radios[idx];
    const connectIcon = radio.elements.card.querySelector(".icon-connect");
    // UI update
    connectIcon.classList.remove("connecting");
    connectIcon.classList.remove("connected");
    connectIcon.classList.add("disconnected");
    connectIcon.parentElement.setAttribute("title", "Disconnected");
    // Update status to disconnected
    radio.status.state = RadioState.DISCONNECTED;
    // Remove selected if it's selected
    if (selectedRadioIdx == idx) {
        deselectRadios();
    }
    // If no more radios connected, set master connect button to disconnected and close serial port
    if (!radios.some(isRadioConnectionAlive)) {
        // Set navbar icon to disconnected
        document.querySelector("#navbar-connect").classList.remove("connected");
        document.querySelector("#navbar-connect").classList.add("disconnected");
        // Close serial port
        window.electronAPI.closeSerialPort();
    }
}

/**
 * Handle a binary message from the radio's websocket
 * @param idx the radio index in radios[]
 * @param event the MessageEvent containing the binary message
 */
function handleEnvelope(idx: number, event: MessageEvent): void {
    // Get the radio
    const radio = radios[idx];

    // Decode to an envelope
    const env = Envelope.decode(new Uint8Array(event.data));

    // Handle a hello first
    if (env.control?.hello) {
        console.debug(`[${radio.cfg.name}] Got Hello`);
        console.debug(env.control.hello);
        // Parse the hello and get the result
        const { result, ack } = handleHello(env.control.hello);
        // Send the ack back to the radio
        sendEnvelope(idx, { control: { helloAck: ack } } );
        // If the hello wasn't accepted, throw an error
        if (!result.accepted) {
            console.error(`[${radio.cfg.name}]: ${result.reason}`);
            disconnectRadio(idx);
        } else {
            // We are handshook
            radio.handshakeComplete = true;
            // If audio isn't set up, do that now
            if (!radio.audioSource) createAudioSource(idx);
            // Connect up the audio
            radio.audioReceiver = new RadioAudioReceiver(audio.context, radio.cfg.name, AudioCodec.OPUS, result.rxSampleRateHz, 1);
            radio.audioReceiver.node.connect(radio.audioSource.filterNode);
            // Radio is connected
            radioConnected(idx);
        }
        return;
    }

    // If we haven't completed the handshake yet, ignore all other messages
    if (!radio.handshakeComplete) return;

    // Next, handle all the control messages
    // Radio status
    if (env.control?.radioStatus) {
        console.debug(`[${radio.cfg.name}] Got new radio status`)
        console.debug(env.control.radioStatus);
        // Call status handler
        radio.requests.onStatus(env.control.radioStatus.state);
        // Update radio status
        radio.status = env.control.radioStatus;
        // Fire the UI update functions
        updateRadioCard(idx);
        updateRadioControls();
        exUpdateRadio(idx);
        // Update audio
        updateAudio(idx);
    // ACK to a message
    } else if (env.control?.ack) {
        radio.requests.resolve(env.control.ack.requestId);
        const acked = env.control.ack.inResponseTo;
        // If it was a TX ACK, unmute the mic and play sound
        if (acked == RadioCommandType.START_TX) {
            // Unmute mic if set
            if (txUnmuteMic) {
                unmuteMicAfter(audio.micUnmuteDelay);
                txUnmuteMic = false;
            }
            // Play sound
            if (config.audio.buttonSounds) playSound('sound-ptt');
        } else if (acked == RadioCommandType.STOP_TX) {
            if (config.audio.buttonSounds) playSound('sound-ptt-end');
        }
        // If it was an ACK to a button release, play the button sound if enabled
        else if (config.audio.buttonSounds && (
            acked == RadioCommandType.BUTTON_RELEASE ||
            acked == RadioCommandType.BUTTON_TOGGLE ||
            acked == RadioCommandType.CHAN_DOWN ||
            acked == RadioCommandType.CHAN_UP)) {
            playSound('sound-click');
        } 
    // NACK to a message
    } else if (env.control?.nack) {
        radio.requests.reject(env.control.nack.requestId, env.control.nack.reason);
        // Print console error
        console.error(`Got NACK for command ${env.control.nack.inResponseTo}: ${env.control.nack.reason}`);
        // Play bonk
        playSound('sound-error');
    // Respond to ping with a pong
    } else if (env.control?.ping) {
        sendEnvelope(idx, { control: { pong: { nonce: env.control.ping.nonce } } });
    // Audio
    } else if (env.audio) {
        if (env.audio.source === AudioSource.SPEAKER) {
            radio.audioReceiver?.recordEnvelopeArrival(env.timestampUs);
            radio.audioReceiver?.handleFrame(env.audio);
        }
    }
}

/**
 * Handle the websocket closing
 * @param {event} event socket closed event
 * @param {int} idx index of radio in radios[]
 */
function handleSocketClose(event: CloseEvent, idx: number) {
    // Get radio
    const radio = radios[idx];
    
    // Console warning
    console.warn(`Websocket connection closed to ${radio.cfg.name}`);
    console.debug(event);
    if (event.reason) {console.warn(event.reason);}

    // UI update
    radioDisconnected(idx);
    updateRadioCard(idx);
}

/**
 * Handle connection errors from the server
 * @param {event} event 
 */
function handleSocketError(event, idx) {
    console.error(`[${radios[idx].cfg.name}]: Websocket connection error:`);
    console.error(event);
}

/**
 * Restart the radio connection
 * @param idx the index of the radio in radios[]
 */
function restartButton(idx: number) {
    const radio = radios[idx];
    // Check if radio is connected
    if (!isRadioConnectionAlive(radio)) {
        console.debug(`Ignoring restart button for radio ${radio.cfg.name}, not connected`);
        return;
    }
    // Get raido index
    console.log(`Restarting radio ${radio.cfg.name}`);
    // Stop PTT if running
    if (radios[idx].status.state == RadioState.TRANSMITTING || selectedRadioIdx == idx) {
        console.info("Stopping PTT and deslecting radio");
        stopPtt();
        deselectRadios();
    }
    // Send reset command to radio
    console.info("Sending reset command");
    sendRadioCommand(idx, RadioCommandType.RESET);
    // Disconnect and reconnect
    disconnectRadio(idx);
    setTimeout(() => {
        connectRadio(idx);
    }, 1000);
}

/***********************************************************************************
    Extension Websocket Functions
***********************************************************************************/

function extensionConnect() {
    // Disconnect if connected
    if (extensionWs) {
        extensionWs.close();
        return;
    }
    // Prepare URL
    const wsUrl = `ws://${config.extension.address}:${config.extension.port}`;
    // Verify valid address
    try {
        const url = new URL(wsUrl);
    }
    catch (_)
    {
        alert("Invalid extension URL, cannot open connection!");
        return;
    }
    // Create the connection
    extensionWs = new WebSocket(wsUrl);
    // Create websocket
    extensionWs.onerror = function(event) { handleExtensionError(event) };
    extensionWs.onmessage = function(event) { recvExtensionMessage(event) };
    extensionWs.onclose = function(event) { handleExtensionClose(event) };
    // Wait for active
    waitForWebsocketConnect(extensionWs, extensionConnected);
}

/**
 * Wait for a websocket connection to be OPEN
 * @param conn The connection to check status of
 * @param callback the callback to fire once the websocket is connected
 */
function waitForWebsocketConnect(conn: WebSocket, callback: Function) {
    if (conn.readyState != WebSocket.OPEN) {
        setTimeout(() => waitForWebsocketConnect(conn, callback), 50);
    } else {
        callback();
    }
}

function extensionConnected() {
    const extStatusSpan = document.querySelector<HTMLSpanElement>("#extension-status");
    extStatusSpan.classList.remove("disconnected");
    extStatusSpan.innerHTML = "Connected";
    extStatusSpan.classList.add("connected");

    document.querySelector("#connect-extension").innerHTML = "Disconnect";
    document.querySelector("#navbar-ext").classList.remove("disconnected");
    document.querySelector("#navbar-ext").classList.add("connected");
}

function handleExtensionClose(event) {
    const extStatusSpan = document.querySelector<HTMLSpanElement>("#extension-status");
    extStatusSpan.classList.remove("connected");
    extStatusSpan.innerHTML = "Disconnected";
    extStatusSpan.classList.add("disconnected");

    document.querySelector("#connect-extension").innerHTML = "Connect";
    document.querySelector("#navbar-ext").classList.remove("connected");
    document.querySelector("#navbar-ext").classList.add("disconnected");
    // Clear websocket
    extensionWs = null;
}

function handleExtensionError(event) {
    console.error(`Got extension socket error: ${event}`);
}

function recvExtensionMessage(event) {
    // Convert to object from JSON
    var msgObj;
    try {
        msgObj = JSON.parse(event.data);
        console.debug(msgObj);
    } catch (e) {
        console.warn(`Got invalid data from extension websocket: ` + event.data);
        console.warn(e);
        return;
    }

    // Iterate through each message and its data (normally we'd only get one at a time, but I suppose you could get more than one)
    for (const [key, value] of Object.entries(msgObj)) {
        // Handle message data based on key type
        switch (key) {
            // Radio status update
            case "selRadio":
                selectRadio(value as number);
                break;
            // Key radio
            case "keyRadio":
                if (!pttActive) {
                    // Select the radio if it isn't
                    if (selectedRadioIdx != value) {
                        selectRadio(value as number);
                    }
                    // Start PTT
                    startPtt(true);
                }
                // Handle alert tone override
                else if (pttActive && selectedRadioIdx == value && alertTonesInProgress) {
                    startPtt(false);
                }
                // Bonk otherwise (presumably another radio is PTTing)
                else {
                    bonk();
                }
                break;
            // Dekey radio
            case "dekeyRadio":
                stopPtt();
                break;
            // Press softkey
            case "pressSoftkey":
                pressSoftkey((value as number)+1);
                break;
            // Release softkey
            case "releaseSoftkey":
                releaseSoftkey((value as number)+1);
                break;
            // Channel command
            case "channel":
                switch (value) {
                    case "up":
                        changeChannel(false);
                        break;
                    case "down":
                        changeChannel(true);
                        break;
                }
                break;
            // Volume command
            case "volume":
                switch (value) {
                    case "up":
                        changeVolume(10);
                        break;
                    case "down":
                        changeVolume(-10);
                        break;
                    case "mute":
                        if (selectedRadioIdx != null) {
                            toggleMute(selectedRadioIdx);
                        }
                        break;
                }
                break;
            // Fallback
            default:
                console.warn(`Unknown message from extension: ${JSON.stringify(msgObj)}`);
                break;
        }
    }
}

function exUpdateRadio(idx) {
    if (extensionWs) {
        if (extensionWs.readyState == WebSocket.OPEN) {
            const obj = {
                radioIdx: idx,
                status: radios[idx].status
            };
            extensionWs.send(JSON.stringify(obj));
        }
    }
}

function exUpdateSelected() {
    if (extensionWs) {
        if (extensionWs.readyState == WebSocket.OPEN) {
            const obj = {
                selRadioIdx: selectedRadioIdx
            }
            extensionWs.send(JSON.stringify(obj));
        }
    }
}

/**
 * Sends the status of the six softkeys to the extension
 * @param {bool[6]} states 
 */
function exUpdateSoftkeys(states) {
    if (extensionWs) {
        if (extensionWs.readyState == WebSocket.OPEN) {
            const obj = {
                softkeys: states
            }
            extensionWs.send(JSON.stringify(obj));
        }
    }
}

/***********************************************************************************
    Utility Functions
***********************************************************************************/

/**
 * Escape a string to regex?
 * 
 * This was also stolen from the aiortc example. Not exactly sure what it does yet
 * @param {string} string string to escape
 * @returns {string} replaced string
 */
function escapeRegExp(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // $& means the whole matched string
}

/**
 * Converts a voltage gain value to the equivalent constant multiplier
 * @param {float} db Gain in decibels
 * @returns gain as a factor relative to 1
 */
function dbToGain(db: number): number {
    return parseFloat(Math.pow(10, db/20).toFixed(3));
}
