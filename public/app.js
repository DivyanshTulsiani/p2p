// --- Global Variables ---
let ws;
let peerConnection;
let dataChannel;
let currentRoomId = null;
let role = null; // 'initiator' or 'responder'

// File transfer state
let selectedFile = null;
const CHUNK_SIZE = 16 * 1024; // 16 KB chunks

// Received file state
let receiveBuffer = [];
let receivedSize = 0;
let incomingFileInfo = null;

// UI Elements
const roomSection = document.getElementById('room-section');
const transferSection = document.getElementById('transfer-section');
const roomInput = document.getElementById('room-input');
const joinBtn = document.getElementById('join-btn');
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');

const fileInput = document.getElementById('file-input');
const fileDetails = document.getElementById('file-details');
const sendBtn = document.getElementById('send-btn');
const dropZone = document.getElementById('drop-zone');

const progressContainer = document.getElementById('progress-container');
const progressPercent = document.getElementById('progress-percent');
const progressBar = document.getElementById('progress-bar');
const progressTitle = document.getElementById('progress-title');

const receivedArea = document.getElementById('received-area');
const downloadList = document.getElementById('download-list');

// WebRTC Configuration using Google's public STUN server
const rtcConfig = {
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};

// --- Initialization & WebSocket Signaling ---

function initWebSocket() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${window.location.host}`);

    ws.onopen = () => {
        updateStatus('Connected to Server', 'connecting');
    };

    ws.onmessage = async (event) => {
        const message = JSON.parse(event.data);
        
        switch (message.type) {
            case 'error':
                alert(message.message);
                break;
                
            case 'room_joined':
                role = message.role;
                currentRoomId = roomInput.value;
                roomSection.classList.add('hidden');
                transferSection.classList.remove('hidden');
                updateStatus('Waiting for peer...', 'connecting');
                
                if (role === 'initiator') {
                    // We wait for responder to join before creating offer
                    console.log('Joined as initiator. Waiting for peer...');
                } else if (role === 'responder') {
                    // Responder is ready, initiator will send offer
                    console.log('Joined as responder. Waiting for offer...');
                    setupWebRTC();
                }
                break;

            case 'peer_joined':
                // Responder joined, initiator should create offer
                console.log('Peer joined. Creating offer...');
                updateStatus('Peer Connected', 'connected');
                setupWebRTC();
                createOffer();
                break;
                
            case 'peer_left':
                console.log('Peer disconnected');
                alert('The other peer disconnected.');
                resetTransferUI();
                updateStatus('Peer Disconnected', 'disconnected');
                break;

            case 'offer':
                console.log('Received offer');
                if (!peerConnection) setupWebRTC();
                await peerConnection.setRemoteDescription(new RTCSessionDescription(message.offer));
                const answer = await peerConnection.createAnswer();
                await peerConnection.setLocalDescription(answer);
                ws.send(JSON.stringify({ type: 'answer', answer, roomId: currentRoomId }));
                break;

            case 'answer':
                console.log('Received answer');
                await peerConnection.setRemoteDescription(new RTCSessionDescription(message.answer));
                break;

            case 'candidate':
                if (peerConnection) {
                    await peerConnection.addIceCandidate(new RTCIceCandidate(message.candidate));
                }
                break;
        }
    };

    ws.onclose = () => {
        updateStatus('Server Disconnected', 'disconnected');
    };
}

// --- WebRTC Setup ---

function setupWebRTC() {
    peerConnection = new RTCPeerConnection(rtcConfig);

    // Handle ICE candidates
    peerConnection.onicecandidate = event => {
        if (event.candidate) {
            ws.send(JSON.stringify({
                type: 'candidate',
                candidate: event.candidate,
                roomId: currentRoomId
            }));
        }
    };

    peerConnection.onconnectionstatechange = () => {
        switch (peerConnection.connectionState) {
            case 'connected':
                updateStatus('Peer Connected', 'connected');
                break;
            case 'disconnected':
            case 'failed':
                updateStatus('Peer Disconnected', 'disconnected');
                break;
        }
    };

    // Data Channel setup
    if (role === 'initiator') {
        // Initiator creates the data channel
        dataChannel = peerConnection.createDataChannel('fileTransfer');
        setupDataChannelEvents(dataChannel);
    } else {
        // Responder listens for the data channel
        peerConnection.ondatachannel = event => {
            dataChannel = event.channel;
            setupDataChannelEvents(dataChannel);
        };
    }
}

async function createOffer() {
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    ws.send(JSON.stringify({ type: 'offer', offer, roomId: currentRoomId }));
}

function setupDataChannelEvents(channel) {
    channel.binaryType = 'arraybuffer'; // Crucial for file transfers

    channel.onopen = () => {
        console.log('Data channel open');
        if (selectedFile) {
            sendBtn.disabled = false;
        }
    };

    channel.onclose = () => {
        console.log('Data channel closed');
    };

    channel.onmessage = event => {
        // Check if message is a string (JSON metadata) or ArrayBuffer (file chunk)
        if (typeof event.data === 'string') {
            const message = JSON.parse(event.data);
            if (message.type === 'file-meta') {
                incomingFileInfo = message.file;
                receiveBuffer = [];
                receivedSize = 0;
                
                // Show UI for incoming file
                progressContainer.classList.remove('hidden');
                progressTitle.textContent = `Receiving: ${incomingFileInfo.name}`;
                updateProgress(0);
            }
        } else if (event.data instanceof ArrayBuffer) {
            receiveBuffer.push(event.data);
            receivedSize += event.data.byteLength;

            const percent = ((receivedSize / incomingFileInfo.size) * 100).toFixed(0);
            updateProgress(percent);

            // Check if file is fully received
            if (receivedSize === incomingFileInfo.size) {
                assembleAndDownloadFile();
            }
        }
    };
}

// --- File Transfer Logic ---

function sendFile() {
    if (!selectedFile || !dataChannel || dataChannel.readyState !== 'open') return;

    sendBtn.disabled = true;
    progressContainer.classList.remove('hidden');
    progressTitle.textContent = `Sending: ${selectedFile.name}`;
    updateProgress(0);

    // 1. Send metadata first
    const metadata = {
        type: 'file-meta',
        file: {
            name: selectedFile.name,
            size: selectedFile.size,
            type: selectedFile.type
        }
    };
    dataChannel.send(JSON.stringify(metadata));

    // 2. Read and send file in chunks
    const reader = new FileReader();
    let offset = 0;

    reader.onerror = error => console.error('Error reading file:', error);
    
    // We only read the next chunk if the channel's buffer is capable of handling it
    const readSlice = offset => {
        const slice = selectedFile.slice(offset, offset + CHUNK_SIZE);
        reader.readAsArrayBuffer(slice);
    };

    reader.onload = e => {
        // Send actual binary data
        dataChannel.send(e.target.result);
        offset += e.target.result.byteLength;

        const percent = ((offset / selectedFile.size) * 100).toFixed(0);
        updateProgress(percent);

        if (offset < selectedFile.size) {
            // Handle backpressure: if bufferedAmount is too high, wait before queueing next chunk
            if (dataChannel.bufferedAmount > 16 * 1024 * 1024) { // wait if > 16MB in buffer
                const checkBuffer = () => {
                    if (dataChannel.bufferedAmount < 8 * 1024 * 1024) {
                        readSlice(offset);
                    } else {
                        setTimeout(checkBuffer, 50); // poll every 50ms
                    }
                };
                checkBuffer();
            } else {
                readSlice(offset);
            }
        } else {
            console.log('File sent successfully!');
            sendBtn.disabled = false;
            progressTitle.textContent = 'Transfer Complete!';
        }
    };

    // Start reading the first slice
    readSlice(offset);
}

function assembleAndDownloadFile() {
    const blob = new Blob(receiveBuffer);
    const url = URL.createObjectURL(blob);
    
    const li = document.createElement('li');
    const nameSpan = document.createElement('span');
    nameSpan.textContent = incomingFileInfo.name;
    
    const downloadLink = document.createElement('a');
    downloadLink.href = url;
    downloadLink.download = incomingFileInfo.name;
    downloadLink.textContent = 'Download';
    downloadLink.className = 'download-link';
    downloadLink.onclick = () => {
        // Optional Cleanup URL Object on click after a short delay
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    };
    
    li.appendChild(nameSpan);
    li.appendChild(downloadLink);
    
    downloadList.appendChild(li);
    receivedArea.classList.remove('hidden');
    progressTitle.textContent = 'Received Successfully!';
}

// --- UI Interactions ---

joinBtn.addEventListener('click', () => {
    const roomId = roomInput.value.trim();
    if (!roomId) {
        alert('Please enter a room ID');
        return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('Server connection not open. Retrying...');
        initWebSocket();
        return;
    }
    ws.send(JSON.stringify({ type: 'join', roomId }));
});

// File Drag & Drop Handlers
['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
    dropZone.addEventListener(eventName, preventDefaults, false);
});

function preventDefaults(e) {
    e.preventDefault();
    e.stopPropagation();
}

['dragenter', 'dragover'].forEach(eventName => {
    dropZone.addEventListener(eventName, () => dropZone.classList.add('dragover'), false);
});

['dragleave', 'drop'].forEach(eventName => {
    dropZone.addEventListener(eventName, () => dropZone.classList.remove('dragover'), false);
});

dropZone.addEventListener('drop', e => {
    const dt = e.dataTransfer;
    if (dt.files && dt.files.length > 0) {
        handleFileSelection(dt.files[0]);
    }
});

fileInput.addEventListener('change', e => {
    if (e.target.files && e.target.files.length > 0) {
        handleFileSelection(e.target.files[0]);
    }
});

function handleFileSelection(file) {
    selectedFile = file;
    fileDetails.textContent = `Selected: ${file.name} (${formatBytes(file.size)})`;
    
    // Allow sending only if fully connected
    if (dataChannel && dataChannel.readyState === 'open') {
        sendBtn.disabled = false;
    }
}

sendBtn.addEventListener('click', sendFile);

// Utilities
function updateStatus(text, className) {
    statusText.textContent = text;
    statusDot.className = `dot ${className}`;
    document.querySelector('.peer-status .dot').className = `dot ${className}`;
    document.querySelector('.peer-status span').textContent = text;
}

function updateProgress(percent) {
    progressBar.style.width = `${percent}%`;
    progressPercent.textContent = `${percent}%`;
}

function formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

function resetTransferUI() {
    progressContainer.classList.add('hidden');
    sendBtn.disabled = true;
    selectedFile = null;
    fileDetails.textContent = "Max limit: Your browser's memory";
    progressBar.style.width = '0%';
    progressPercent.textContent = '0%';
}

// Start WebSocket connection right away
initWebSocket();
