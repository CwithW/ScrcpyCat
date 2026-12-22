import { ref, onUnmounted } from 'vue'
import { useDeviceStore } from '@/stores/devices'
import { keyboardTextEvent } from '@/utils/settings'
import { debugInfo, debugLog, debugWarn } from '@/utils/debug'
import { WebCodecsRenderer } from '@/utils/webcodecsRenderer'
import { openTerminalSession } from '@/utils/terminalSession'
import { isWebRTCAvailable, WEBRTC_UNAVAILABLE_MESSAGE } from '@/utils/webrtc'
import { parseAudioFrame } from '@/utils/websocketAudio'
import { issueWebSocketTicket } from '@/utils/websocketTicket'

export function useWebRTC(deviceId, options = {}) {
  const status = ref('disconnected')
  const signalingReady = ref(false)
  const error = ref(null)
  const audioMuted = ref(false)
  const audioError = ref(null)
  let audioFrameCallback = null
  const cameraSupport = ref(false)
  const agentVersion = ref('unknown')
  const isWebCodecsActive = ref(false)

  // 只读分享模式：屏蔽一切输入注入（触控/滚动/键盘/文本/剪贴板）。
  // Agent 还会执行控制平面下发的可信权限，防止绕过界面直接发送输入。
  const viewOnly = options.view_only === true

  let webrtcObj = null
  let ws = null
  let reconnectTimer = null
  let reconnectAttempt = 0
  let reconnectEnabled = false
  let reconnectShareToken = null
  let reconnectSharePassword = ''
  let connectionGeneration = 0
  let pc = null
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }]
  let inputChannel = null
  let clipboardChannel = null
  let pendingCandidates = []
  let videoElementGetter = null  // 获取 video 元素的函数
  let canvasElementGetter = null // 获取 canvas 元素的函数 (WebCodecs 极速锁相渲染)
  let webcodecsRenderer = null
  let videoStream = null
  let audioStream = null
  let audioElement = null
  let audioContext = null
  let audioSourceNode = null
  let audioGainNode = null
  let audioUnlockHandler = null
  let touchSeq = 0
  const DEVICE_W = ref(1080)
  const DEVICE_H = ref(1920)
  let controlEventCallback = null

  let cameraChannel = null

  const localCandidates = []
  const remoteCandidates = []
  let cameraStream = null
  let cameraIntervalId = null

  function getOption(key, def) {
    if (options[key] !== undefined) return options[key]
    try {
      const devStored = localStorage.getItem(`cloudphone_settings_${deviceId}`)
      if (devStored) {
        const val = JSON.parse(devStored)[key]
        if (val !== undefined) return val
      }
      const globalStored = localStorage.getItem('cloudphone_settings')
      if (globalStored) {
        const val = JSON.parse(globalStored)[key]
        if (val !== undefined) return val
      }
    } catch (e) {}
    return def
  }

  function failConnection(message) {
    disconnect()
    error.value = message
    status.value = 'error'
  }

  async function connect(shareTokenParam = null, sharePwdParam = '') {
    reconnectEnabled = true
    reconnectAttempt = 0
    reconnectShareToken = shareTokenParam
    reconnectSharePassword = sharePwdParam
    const generation = ++connectionGeneration
    clearReconnectTimer()
    cleanupConnection()
    await openConnection(shareTokenParam, sharePwdParam, false, generation)
  }

  async function openConnection(shareTokenParam, sharePwdParam, reconnecting, generation) {
    status.value = 'connecting'
    signalingReady.value = false
    error.value = null

    if (import.meta.env.VITE_DEMO_MODE === 'true') {
      setTimeout(() => {
        status.value = 'connected'
      }, 300)
      return
    }

    if (!options.signalingOnly && !isWebRTCAvailable()) {
      failConnection(WEBRTC_UNAVAILABLE_MESSAGE)
      return
    }

    const wsProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    let ticket
    try {
      ticket = await issueWebSocketTicket(shareTokenParam || '', sharePwdParam)
    } catch (err) {
      if (reconnecting && reconnectEnabled) {
        error.value = err.message
        scheduleReconnect()
        return
      }
      failConnection(err.message)
      return
    }
    if (!reconnectEnabled || generation !== connectionGeneration) return
    const wsUrl = `${wsProtocol}//${location.host}/connect_client?ticket=${encodeURIComponent(ticket)}`
    
    debugLog('[Signaling] Connecting to signaling service')
    ws = new WebSocket(wsUrl)
    ws.binaryType = 'arraybuffer'
    const signalingSocket = ws

    ws.onopen = () => {
      if (ws !== signalingSocket) return
      debugLog('[Signaling] WebSocket connected')
      reconnectAttempt = 0
      error.value = null
      status.value = 'signaling'
      ws.send(JSON.stringify({
        message_type: 'connect',
        device_id: deviceId
      }))
    }

    ws.onmessage = async (evt) => {
      if (ws !== signalingSocket) return
      if (evt.data instanceof ArrayBuffer) {
        const packet = parseAudioFrame(evt.data, deviceId)
        if (packet) audioFrameCallback?.(packet)
        return
      }
      if (typeof evt.data !== 'string') return
      let msg
      try {
        msg = JSON.parse(evt.data)
      } catch (e) {
        console.error('[Signaling] Failed to parse message:', e)
        failConnection('信令消息格式无效，请重新连接。')
        return
      }
      try {
        debugLog('[Signaling] Received:', msg.message_type || msg.type, msg)
        await handleMessage(msg)
      } catch (e) {
        if (ws !== signalingSocket) return
        console.error('[Signaling] Failed to handle message:', e)
        failConnection('连接协商失败：' + e.message)
      }
    }

    ws.onerror = (e) => {
      error.value = 'WebSocket error'
      status.value = 'error'
      console.error('WebSocket error:', e)
    }

    ws.onclose = () => {
      if (ws !== signalingSocket) return
      debugLog('[Signaling] WebSocket closed')
      ws = null
      cleanupConnection()
      if (reconnectEnabled) scheduleReconnect()
    }
  }

  function clearReconnectTimer() {
    if (!reconnectTimer) return
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  function scheduleReconnect() {
    if (!reconnectEnabled || reconnectTimer) return
    const generation = connectionGeneration
    const delay = Math.min(1000 * (2 ** Math.min(reconnectAttempt, 4)), 15000)
    reconnectAttempt += 1
    status.value = 'reconnecting'
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!reconnectEnabled || generation !== connectionGeneration) return
      void openConnection(reconnectShareToken, reconnectSharePassword, true, generation)
    }, delay)
  }

  function handleMessage(msg) {
    const type = msg.message_type || msg.type
    switch (type) {
      case 'config':
        if (msg.device_info) handleDeviceInfo(msg.device_info)
        signalingReady.value = true
        status.value = 'waiting_offer'
        if (msg.ice_servers && msg.ice_servers.length > 0) {
          iceServers = msg.ice_servers
          debugLog('[WebRTC] ICE Servers updated from config:', iceServers)
        }
        if (options.signalingOnly) { status.value = 'connected'; break }
        // 发送 request-offer 请求，附加 IP 协议偏好设置以通知 Agent 动态调整网络栈
        const offerPayload = { 
          type: 'request-offer',
          ip_preference: getOption('ipPreference', 'auto')
        }
        if (Object.keys(options).length > 0) {
          offerPayload.scrcpy_options = options
        }
        sendForward(offerPayload)
        break
      case 'device_info':
        handleDeviceInfo(msg.device_info)
        break
      case 'device_msg':
        return handleDeviceMessage(msg.payload)
      case 'command_result':
        handleCommandResult(msg)
        break
      case 'clipboard':
        if (options.signalingOnly || clipboardChannel?.readyState !== 'open') clipboardCallback?.(msg.payload)
        break
      case 'screenshot_response':
        if (msg.error) { error.value = msg.error; break }
        handleScreenshot(msg.data)
        break
      case 'pty_data':
      case 'pty_opened':
      case 'pty_closed':
      case 'pty_error':
        terminalSessions.get(msg.session_id)?.handleMessage(msg)
        break
      case 'audio_error':
        audioError.value = msg.error || '设备音频不可用'
        break
      case 'capability_error':
      case 'error':
        error.value = msg.error || 'Server error'
        status.value = 'error'
        break
    }
  }

  function handleDeviceInfo(info) {
    if (info) {
      if (info.agent_version || info.app_version) {
        agentVersion.value = info.agent_version || info.app_version
      }
      if (info.displays && info.displays.length > 0) {
        const display = info.displays[0]
        DEVICE_W.value = display.x_res || 1080
        DEVICE_H.value = display.y_res || 1920
        debugLog(`[WebRTC] Device dimensions updated: ${DEVICE_W.value}x${DEVICE_H.value}`)
      }
    }
  }
async function handleDeviceMessage(payload) {
  if (!payload || !payload.type) return

  switch (payload.type) {
    case 'offer': {
      if (options.signalingOnly) return
      debugLog('[WebRTC] Received offer, length:', payload.sdp.length)
      cameraSupport.value = payload.camera_support === true
      if (!cameraSupport.value) {
        debugWarn('[WebRTC] Agent does not support camera injection')
      }
      const peer = createPeerConnection()
      const filteredOfferSdp = filterSDPCandidates(payload.sdp)
      await peer.setRemoteDescription(new RTCSessionDescription({
        type: 'offer',
        sdp: filteredOfferSdp
      }))
      if (pc !== peer) return
      for (const candidate of pendingCandidates.splice(0)) {
        if (shouldKeepCandidate(candidate.candidate)) await peer.addIceCandidate(new RTCIceCandidate(candidate))
      }
      const answer = await peer.createAnswer()
      if (pc !== peer) return
      // 编码码率与 BWE 上下限由 Agent 按连接参数控制。
      await peer.setLocalDescription(answer)
      if (pc !== peer) return
      sendAnswer()
      status.value = 'connecting_webrtc'
      break
    }

    case 'ice-candidate':
      if (options.signalingOnly) return
      if (!isWebRTCAvailable()) throw new Error(WEBRTC_UNAVAILABLE_MESSAGE)
      if (!pc && payload.candidate) { pendingCandidates.push(payload.candidate); break }
      if (pc && payload.candidate) {
        const candStr = payload.candidate.candidate
        remoteCandidates.push(candStr)
        if (shouldKeepCandidate(candStr)) {
          debugLog('[WebRTC] Received remote ICE candidate (accepted):', candStr)
          if (!pc.remoteDescription) pendingCandidates.push(payload.candidate)
          else pc.addIceCandidate(new RTCIceCandidate(payload.candidate))
            .catch(e => console.warn('ICE error:', e))
        } else {
          debugLog('[WebRTC] Received remote ICE candidate (filtered out):', candStr)
        }
      }
      break

    case 'command_result':
      handleCommandResult(payload)
      break

    case 'scrcpy_error':
      console.error('[WebRTC] scrcpy-server error:', payload.message)
      // 如果是相机ID不存在引发的异常，自动清除该设备的异常相机本地缓存偏好，防止死锁
      if (payload.message && payload.message.includes('Camera with id')) {
        try {
          localStorage.removeItem(`cloudphone_camera_pref_${deviceId}`)
        } catch (e) {}
      }
      error.value = payload.message || 'scrcpy-server 启动失败'
      status.value = 'error'
      if (pc) {
        pc.close()
        pc = null
      }
      break
    }
  }

  function sendInjectData(channel, payload, targetDeviceIds = null) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      const msg = {
        message_type: 'inject_data',
        device_id: deviceId,
        channel: channel,
        payload: payload
      }
      if (Array.isArray(targetDeviceIds) && targetDeviceIds.length > 0) {
        msg.target_device_ids = targetDeviceIds
      }
      ws.send(JSON.stringify(msg))
    }
  }

  const commandPromises = new Map()
  const terminalSessions = new Map()

  function sendCommand(command) {
    const requestId = Math.random().toString(36).substring(7)
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        message_type: 'command',
        device_id: deviceId,
        request_id: requestId,
        command: command
      }))
    }
    return requestId
  }

  function executeCommand(command, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const requestId = sendCommand(command)
      const timer = setTimeout(() => {
        if (commandPromises.has(requestId)) {
          commandPromises.delete(requestId)
          reject(new Error(`命令执行超时 (${timeoutMs}ms)`))
        }
      }, timeoutMs)
      commandPromises.set(requestId, { resolve, reject, timer })
    })
  }

  let commandCallback = null
  function onCommandResult(callback) {
    commandCallback = callback
  }

  function handleCommandResult(result) {
    const reqId = result.request_id
    if (reqId && commandPromises.has(reqId)) {
      const { resolve, timer } = commandPromises.get(reqId)
      clearTimeout(timer)
      commandPromises.delete(reqId)
      resolve(result)
    }
    if (commandCallback) {
      commandCallback(result)
    }
  }

  function filterSDPCandidates(sdp) {
    if (!sdp) return sdp
    const lines = sdp.split('\r\n')
    const filteredLines = lines.filter(line => {
      if (line.startsWith('a=candidate:')) {
        return shouldKeepCandidate(line)
      }
      return true
    })
    return filteredLines.join('\r\n')
  }

  function sendAnswer() {
    if (!pc || !pc.localDescription) return
    debugLog('[WebRTC] Sending answer')
    const filteredSdp = filterSDPCandidates(pc.localDescription.sdp)
    sendForward({
      type: 'answer',
      sdp: filteredSdp
    })
  }

  function getAudioGain() {
    const value = Number(options.audio_gain ?? options.audioGain ?? 1)
    if (!Number.isFinite(value)) return 1
    return Math.max(0, Math.min(5, value))
  }

  function getAudioLowLatency() {
    return Boolean(options.audio_low_latency ?? options.audioLowLatency)
  }

  function clearAudioUnlockHandler() {
    if (audioUnlockHandler) {
      window.removeEventListener('pointerdown', audioUnlockHandler, { capture: true })
      window.removeEventListener('keydown', audioUnlockHandler, { capture: true })
      window.removeEventListener('touchstart', audioUnlockHandler, { capture: true })
      window.removeEventListener('click', audioUnlockHandler, { capture: true })
      audioUnlockHandler = null
    }
  }

  function cleanupAudioPlayback() {
    clearAudioUnlockHandler()
    if (audioSourceNode) {
      audioSourceNode.disconnect()
      audioSourceNode = null
    }
    if (audioGainNode) {
      audioGainNode.disconnect()
      audioGainNode = null
    }
    if (audioContext) {
      audioContext.close().catch(() => {})
      audioContext = null
    }
    if (audioElement) {
      audioElement.pause()
      audioElement.srcObject = null
      audioElement.remove()
      audioElement = null
    }
    audioStream = null
  }

  function playAudioElement(gain) {
    if (!audioStream) return

    clearAudioUnlockHandler()

    if (audioElement) {
      audioElement.pause()
      audioElement.srcObject = null
      audioElement.remove()
      audioElement = null
    }

    audioElement = new Audio()
    audioElement.autoplay = true
    audioElement.playsInline = true
    audioElement.muted = audioMuted.value
    audioElement.volume = Math.min(1, gain)
    audioElement.srcObject = audioStream
    audioElement.style.display = 'none'
    document.body.appendChild(audioElement)

    const play = () => {
      if (!audioElement) return
      audioElement.play()
        .then(() => {
          debugLog('[WebRTC] Audio element playing, volume:', audioElement.volume)
          clearAudioUnlockHandler()
        })
        .catch(err => {
          debugWarn('[WebRTC] audio play() blocked, waiting for user gesture:', err)
          if (!audioUnlockHandler) {
            audioUnlockHandler = () => play()
            window.addEventListener('pointerdown', audioUnlockHandler, { once: true, capture: true })
            window.addEventListener('keydown', audioUnlockHandler, { once: true, capture: true })
            window.addEventListener('touchstart', audioUnlockHandler, { once: true, capture: true })
            window.addEventListener('click', audioUnlockHandler, { once: true, capture: true })
          }
        })
    }

    audioElement.addEventListener('canplay', play, { once: true })
    audioElement.addEventListener('playing', () => {
      debugLog('[WebRTC] audio element state=playing')
    })
    audioElement.addEventListener('error', () => {
      console.warn('[WebRTC] audio element error:', audioElement?.error)
    })
    play()
  }

  function playAudioTrack(track) {
    if (options.audio === false) return

    cleanupAudioPlayback()
    audioStream = new MediaStream([track])
    const gain = getAudioGain()

    if ((gain > 1 || getAudioLowLatency()) && (window.AudioContext || window.webkitAudioContext)) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext
      audioContext = new AudioContextClass({ latencyHint: 'interactive' })
      audioSourceNode = audioContext.createMediaStreamSource(audioStream)
      audioGainNode = audioContext.createGain()
      audioGainNode.gain.value = audioMuted.value ? 0 : gain
      audioSourceNode.connect(audioGainNode).connect(audioContext.destination)
      const resume = () => audioContext?.resume().catch(() => {})
      resume()
      if (audioContext.state === 'suspended') {
        audioUnlockHandler = resume
        window.addEventListener('pointerdown', resume, { once: true, capture: true })
        window.addEventListener('keydown', resume, { once: true, capture: true })
      }
    } else {
      playAudioElement(gain)
    }

    if (track.addEventListener) {
      track.addEventListener('ended', cleanupAudioPlayback, { once: true })
    }
  }

  function shouldKeepCandidate(candidateStr) {
    if (!candidateStr) return false

    // 1. 直连与中转过滤
    const isRelay = candidateStr.indexOf('typ relay') !== -1
    const pathPref = getOption('connectionPath', 'auto')
    if (pathPref === 'relay' && !isRelay) {
      return false // 仅中转模式，丢弃非中转 Candidate
    }
    if (pathPref === 'direct' && isRelay) {
      return false // 仅直连模式，丢弃中转 Candidate
    }

    // 2. 鲁棒的 IPv4 与 IPv6 过滤（不依赖固定的 parts[4] 索引偏移）
    let isIPv6 = false
    let isIPv4 = false
    const parts = candidateStr.trim().split(/\s+/)
    for (const part of parts) {
      if (part.startsWith('candidate:') || part.startsWith('a=candidate:')) {
        continue
      }
      if (part.split(':').length >= 3) {
        isIPv6 = true
        break
      }
      if (part.split('.').length === 4) {
        isIPv4 = true
        break
      }
    }

    const ipPref = getOption('ipPreference', 'auto')
    if (ipPref === 'ipv4' && isIPv6) {
      return false // 强制 IPv4，丢弃 IPv6 Candidate
    }
    if (ipPref === 'ipv6' && isIPv4) {
      return false // 强制 IPv6，丢弃 IPv4 Candidate
    }
    return true
  }

  function createPeerConnection() {
    if (!isWebRTCAvailable()) throw new Error(WEBRTC_UNAVAILABLE_MESSAGE)
    if (pc) return pc

    localCandidates.length = 0
    remoteCandidates.length = 0

    const iceTransportPolicy = getOption('connectionPath', 'auto') === 'relay' ? 'relay' : 'all'
    const renderEnginePref = getOption('renderEngine', 'video')
    const enableInsertable = (renderEnginePref === 'webcodecs' && WebCodecsRenderer.isSupported())
    debugLog('[WebRTC] Creating RTCPeerConnection with servers:', iceServers, 'policy:', iceTransportPolicy, 'insertableStreams:', enableInsertable)
    pc = new RTCPeerConnection({
      iceServers: iceServers,
      iceTransportPolicy: iceTransportPolicy,
      encodedInsertableStreams: enableInsertable
    })


    videoStream = new MediaStream()

    pc.ontrack = (evt) => {
      debugLog('[WebRTC] ontrack event:', evt.track.kind, evt.streams)
      if (evt.track.kind === 'audio') {
        // 减少浏览器默认的音频预缓冲；不支持该提示的浏览器保留自身策略。
        if ('jitterBufferTarget' in evt.receiver) {
          try { evt.receiver.jitterBufferTarget = 40 } catch {}
        }
        // ⚡ 当开启 encodedInsertableStreams 时（例如 WebCodecs 模式），
        // 浏览器将音频接收端也置于 Insertable Streams 拦截管线中。
        // 若不读取并通过 pipeTo 直通 writable，编码的 Opus 数据包将积压在队列中，
        // 导致浏览器原生音频解码器接收不到任何数据，画面动作流畅但毫无声音。
        if (enableInsertable && evt.receiver && evt.receiver.createEncodedStreams) {
          try {
            const { readable, writable } = evt.receiver.createEncodedStreams()
            readable.pipeTo(writable).catch(e => console.warn('[WebRTC] Audio insertable streams pipeTo error:', e))
          } catch (e) {
            console.warn('[WebRTC] Audio createEncodedStreams error:', e)
          }
        }

        if (options.audio === false) return
        playAudioTrack(evt.track)
        return
      }

      // 纯数据通道连接（如文件管理器专用连接）：不挂接视频，避免无谓的视频解码开销
      if (options.video === false) {
        debugLog('[WebRTC] video track ignored (options.video === false)')
        return
      }

      const canvas = canvasElementGetter ? canvasElementGetter() : null

      // ⚡ 仅当用户选择 webcodecs 模式时，尝试 WebCodecs + WebGL/Canvas 极速锁相渲染管线
      if (renderEnginePref === 'webcodecs' && canvas && WebCodecsRenderer.isSupported() && evt.receiver && evt.receiver.createEncodedStreams) {
        debugLog('[WebRTC] ⚡ Activating WebCodecs Phase-Locked Hardware Renderer')
        if (webcodecsRenderer) {
          webcodecsRenderer.stop()
        }
        webcodecsRenderer = new WebCodecsRenderer(canvas, {
          onFrameSizeChange: (w, h) => {
            if (!DEVICE_W.value || !DEVICE_H.value) {
              DEVICE_W.value = w
              DEVICE_H.value = h
            }
            if (frameSizeCallback) {
              frameSizeCallback(w, h)
            }
          }
        })
        const started = webcodecsRenderer.start(evt.receiver)
        if (started) {
          isWebCodecsActive.value = true
          return
        }
      }

      // 回退至 HTML5 <video> 传统渲染模式
      isWebCodecsActive.value = false
      if (enableInsertable && evt.receiver && evt.receiver.createEncodedStreams) {
        try {
          const { readable, writable } = evt.receiver.createEncodedStreams()
          readable.pipeTo(writable).catch(e => console.warn('[WebRTC] pipeTo error:', e))
        } catch (e) {
          console.warn('[WebRTC] createEncodedStreams pipeTo fallback error:', e)
        }
      }

      const video = videoElementGetter ? videoElementGetter() : null
      if (video) {
        if (!videoStream) videoStream = new MediaStream()
        const exists = videoStream.getTracks().some(track => track.id === evt.track.id)
        if (!exists) {
          videoStream.addTrack(evt.track)
        }
        video.srcObject = videoStream
        debugLog('[WebRTC] Set srcObject to video element')
        // 强制播放
        video.play().catch(e => console.warn('[WebRTC] play() failed:', e))
      } else {
        console.error('[WebRTC] videoElement is null!')
      }
    }

    pc.onicecandidate = (evt) => {
      if (evt.candidate) {
        const candStr = evt.candidate.candidate
        localCandidates.push(candStr)
        if (shouldKeepCandidate(candStr)) {
          debugLog('[WebRTC] Sending local ICE candidate (accepted):', candStr)
          sendForward({
            type: 'ice-candidate',
            candidate: {
              candidate: evt.candidate.candidate,
              sdpMid: evt.candidate.sdpMid,
              sdpMLineIndex: evt.candidate.sdpMLineIndex
            }
          })
        } else {
          debugLog('[WebRTC] Sending local ICE candidate (filtered out):', candStr)
        }
      }
    }

    function diagnoseConnectionFailure() {
      let advice = 'WebRTC 握手建连失败。建议检查：1. 确认设备端与本端网络是否在同一局域网；2. 若处于公网/跨网访问，请确认系统是否配置并开启了有效的 TURN 中转服务器。'
      
      const hasOnlyDockerOrLoopback = remoteCandidates.length > 0 && remoteCandidates.every(cand => {
        const parts = cand.split(' ')
        if (parts.length >= 5) {
          const ip = parts[4]
          return ip === '127.0.0.1' || ip.startsWith('172.17.') || ip.startsWith('172.18.') || ip.startsWith('172.16.') || ip.startsWith('172.19.') || ip.startsWith('172.20.') || ip.startsWith('172.30.')
        }
        return false
      })

      const clientHasPhysicalLanIp = localCandidates.some(cand => {
        const parts = cand.split(' ')
        if (parts.length >= 5) {
          const ip = parts[4]
          return ip.startsWith('192.168.') || ip.startsWith('10.')
        }
        return false
      })

      if (hasOnlyDockerOrLoopback && clientHasPhysicalLanIp) {
        advice = 'Agent 上报的容器地址无法从当前网络访问。请检查 Linux Agent 是否使用 host 网络，以及控制平面的 TURN 地址与中继端口是否可达。'
        return advice
      }

      const hasClashTun = localCandidates.some(cand => {
        const parts = cand.split(' ')
        if (parts.length >= 5) {
          const ip = parts[4]
          return ip.startsWith('198.18.')
        }
        return false
      })

      if (hasClashTun) {
        advice = '网络连接受阻。检测到您的电脑启用了网络代理软件的 Tun 虚拟网卡模式（常见 IP 198.18.x.x）。该模式会拦截或篡改 WebRTC UDP 握手数据包。建议您暂时关闭代理软件的 Tun 模式后重新连接。'
        return advice
      }

      return advice
    }

    pc.oniceconnectionstatechange = () => {
      debugLog('[WebRTC] ICE Connection State:', pc.iceConnectionState)
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        status.value = 'connected'
      } else if (pc.iceConnectionState === 'failed') {
        error.value = '连接失败: ' + diagnoseConnectionFailure()
        status.value = 'error'
      }
    }

    pc.onconnectionstatechange = () => {
      debugLog('[WebRTC] Connection State:', pc.connectionState)
      if (pc.connectionState === 'connected') {
        status.value = 'connected'
      } else if (pc.connectionState === 'failed') {
        error.value = '连接失败: ' + diagnoseConnectionFailure()
        status.value = 'error'
      } else if (pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
        status.value = 'disconnected'
      }
    }

    pc.ondatachannel = (evt) => {
      debugLog('[WebRTC] Received DataChannel:', evt.channel.label)
      if (evt.channel.label === 'input-channel') {
        inputChannel = evt.channel
        inputChannel.onopen = () => {
          debugLog('[DataChannel] input-channel OPEN')
        }
        inputChannel.onclose = () => {
          debugLog('[DataChannel] input-channel CLOSED')
        }
        inputChannel.onerror = (e) => console.error('[DataChannel] Error:', e)
      } else if (evt.channel.label === 'clipboard-channel') {
        clipboardChannel = evt.channel
        clipboardChannel.onopen = () => {
          debugLog('[DataChannel] clipboard-channel OPEN')
        }
        clipboardChannel.onmessage = (evt) => {
          try {
            let dataStr = evt.data
            if (evt.data instanceof ArrayBuffer) {
              dataStr = new TextDecoder().decode(evt.data)
            }
            const msg = JSON.parse(dataStr)
            if (msg.type === 'clipboard' && clipboardCallback) {
              clipboardCallback({
                text: msg.text,
                source: msg.source || 'device',
                originClientId: msg.origin_client_id ?? null
              })
            }
          } catch (e) {
            console.error('[DataChannel] Failed to parse clipboard msg:', e)
          }
        }
        clipboardChannel.onclose = () => {
          debugLog('[DataChannel] clipboard-channel CLOSED')
        }
      } else if (evt.channel.label === 'camera-channel') {
        cameraChannel = evt.channel
        cameraChannel.onopen = () => {
          debugLog('[DataChannel] camera-channel OPEN')
        }
        cameraChannel.onmessage = (evt) => {
          try {
            let dataStr = evt.data
            if (evt.data instanceof ArrayBuffer) {
              dataStr = new TextDecoder().decode(evt.data)
            }
            const msg = JSON.parse(dataStr)
            if (msg.action === 'start') {
              debugLog('[Camera] Received start command from Agent')
              startCameraStreaming()
            } else if (msg.action === 'stop') {
              debugLog('[Camera] Received stop command from Agent')
              stopCameraStreaming()
            }
          } catch (e) {
            // 忽略非控制消息解析错误
          }
        }
        cameraChannel.onclose = () => {
          debugLog('[DataChannel] camera-channel CLOSED')
          stopCameraStreaming()
        }
        cameraChannel.onerror = (e) => console.error('[DataChannel] camera-channel Error:', e)
      }
    }
    return pc
  }

  // --- 统计监控逻辑 ---
  let prevStats = { timestamp: 0, bytesReceived: 0, framesDecoded: 0 }
  let pauseCount = 0
  let wasPaused = false

  async function getVideoStats() {
    if (!pc) return null
    try {
      const stats = await pc.getStats()
      let currentRtt = 0
      let activePair = null
      
      // First pass to find RTT and active candidate pair
      for (const report of stats.values()) {
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          activePair = report
          currentRtt = (report.currentRoundTripTime || 0) * 1000
          break
        }
      }

      if (!activePair) {
        for (const report of stats.values()) {
          if (report.type === 'candidate-pair' && (report.nominated || report.selected)) {
            activePair = report
            if (report.currentRoundTripTime !== undefined) {
              currentRtt = report.currentRoundTripTime * 1000
            }
            break
          }
        }
      }

      let connectionType = 'UDP p2p'
      if (activePair) {
        const localCand = stats.get(activePair.localCandidateId)
        if (localCand) {
          const proto = (localCand.protocol || 'udp').toUpperCase()
          const candType = localCand.candidateType // 'host', 'srflx', 'prflx', 'relay'
          if (candType === 'relay') {
            connectionType = `${proto} relay`
          } else {
            connectionType = `${proto} p2p`
          }
        }
      }

      for (const report of stats.values()) {
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
          const now = report.timestamp
          const dt = prevStats.timestamp ? (now - prevStats.timestamp) / 1000 : 0

          let fps = 0
          let framesDecodedVal = report.framesDecoded || 0
          let decodeTimeNum = 0
          let jbDelayNum = 0

          if (isWebCodecsActive.value && webcodecsRenderer) {
            fps = webcodecsRenderer.currentFps.toFixed(0)
            framesDecodedVal = webcodecsRenderer.totalFramesDecoded
            decodeTimeNum = 0.5 // WebCodecs GPU 硬件解码耗时 < 0.5ms
            jbDelayNum = 0     // 极速锁相直通模式绕过了 JitterBuffer
          } else {
            const newFrames = framesDecodedVal - prevStats.framesDecoded
            fps = dt > 0 ? (newFrames / dt).toFixed(0) : 0
            jbDelayNum = (report.jitterBufferDelay / (report.jitterBufferEmittedCount || 1) * 1000) || 0
            decodeTimeNum = (report.totalDecodeTime / (framesDecodedVal || 1) * 1000) || 0

            if (dt > 0 && newFrames === 0 && !wasPaused && status.value === 'connected') {
              pauseCount++
              wasPaused = true
              debugWarn('[VideoTrace] decode-pause', {
                pauseCount,
                ts: Date.now(),
                dtMs: Math.round(dt * 1000),
                framesDecoded: framesDecodedVal,
                bytesReceived: report.bytesReceived,
                pliCount: report.pliCount || 0,
                packetsLost: report.packetsLost || 0,
                jitterBufferDelay: report.jitterBufferDelay,
                jitterBufferEmittedCount: report.jitterBufferEmittedCount
              })
            } else if (newFrames > 0) {
              if (wasPaused) {
                debugInfo('[VideoTrace] decode-resume', {
                  ts: Date.now(),
                  newFrames,
                  framesDecoded: framesDecodedVal,
                  pliCount: report.pliCount || 0,
                  packetsLost: report.packetsLost || 0
                })
              }
              wasPaused = false
            }
          }

          const bitrate = dt > 0 ? ((report.bytesReceived - prevStats.bytesReceived) * 8 / dt / 1000).toFixed(0) : 0
          const jbDelay = jbDelayNum.toFixed(0)
          
          // Estimate E2E latency: RTT (network) + JB (buffer) + Decode (client) + 10ms (server processing)
          const e2eDelay = (currentRtt + jbDelayNum + decodeTimeNum + 10).toFixed(0)

          const pliCount = report.pliCount || 0
          const lostCount = report.packetsLost || 0

          prevStats = {
            timestamp: now,
            bytesReceived: report.bytesReceived,
            framesDecoded: framesDecodedVal
          }

          return { fps, bitrate, jbDelay, e2eDelay, rtt: currentRtt.toFixed(0), pliCount, pauseCount, lostCount, connectionType }
        }
      }
    } catch (e) {
      // ignore
    }
    return null
  }

  function resetStats() {
    prevStats = { timestamp: 0, bytesReceived: 0, framesDecoded: 0 }
    pauseCount = 0
    wasPaused = false
  }

  function setAudioMuted(muted) {
    audioMuted.value = Boolean(muted)
    if (audioGainNode) audioGainNode.gain.value = audioMuted.value ? 0 : getAudioGain()
    if (audioElement) {
      audioElement.muted = audioMuted.value
    }
  }

  function toggleAudioMuted() {
    setAudioMuted(!audioMuted.value)
    return audioMuted.value
  }

  function onAudioFrame(callback) {
    audioFrameCallback = callback
  }

  function startAudioForwarding(audioOptions) {
    audioError.value = null
    if (ws?.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify({ ...audioOptions, message_type: 'start_audio', device_id: deviceId, audio: true }))
    return true
  }

  function stopAudioForwarding() {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ message_type: 'stop_audio', device_id: deviceId }))
    }
  }

  function sendForward(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        message_type: 'forward',
        device_id: deviceId,
        payload
      }))
    }
  }

  function sendTouch(action, clientX, clientY, id = 0, rotatedCoord = null) {
    if (viewOnly) return
    if (!inputChannel || inputChannel.readyState !== 'open') return
    const activeEl = (isWebCodecsActive.value && canvasElementGetter) ? canvasElementGetter() : (videoElementGetter ? videoElementGetter() : null)
    if (!activeEl) return
    const videoW = activeEl.videoWidth || activeEl.width || DEVICE_W.value
    const videoH = activeEl.videoHeight || activeEl.height || DEVICE_H.value
    if (!videoW || !videoH) return
    const seq = ++touchSeq
    const clientTsMs = Date.now()

    const isDefaultLandscape = DEVICE_W.value > DEVICE_H.value
    const isVideoLandscape = videoW > videoH
    const isRotated = isVideoLandscape !== isDefaultLandscape
    const targetW = isRotated ? DEVICE_H.value : DEVICE_W.value
    const targetH = isRotated ? DEVICE_W.value : DEVICE_H.value

    let finalX, finalY

    // 如果提供了预计算的旋转坐标，直接使用
    if (rotatedCoord && rotatedCoord.isRotated) {
      // rotatedCoord.x/y 是相对于原始视频尺寸的坐标，按比例映射回逻辑尺寸
      const x = Math.round(rotatedCoord.x / videoW * targetW)
      const y = Math.round(rotatedCoord.y / videoH * targetH)
      finalX = Math.max(0, Math.min(targetW, x))
      finalY = Math.max(0, Math.min(targetH, y))
    } else {
      // 正常计算
      const rect = activeEl.getBoundingClientRect()
      const clientW = rect.width
      const clientH = rect.height

      // 计算 object-fit: contain 下视频实际显示的尺寸和偏移
      const videoRatio = videoW / videoH
      const clientRatio = clientW / clientH

      let actualW, actualH, offsetX, offsetY
      if (clientRatio > videoRatio) {
        // 左右有黑边 (Pillarbox)
        actualH = clientH
        actualW = clientH * videoRatio
        offsetX = (clientW - actualW) / 2
        offsetY = 0
      } else {
        // 上下有黑边 (Letterbox)
        actualW = clientW
        actualH = clientW / videoRatio
        offsetX = 0
        offsetY = (clientH - actualH) / 2
      }

      // 计算相对于实际视频内容的坐标
      const relativeX = clientX - rect.left - offsetX
      const relativeY = clientY - rect.top - offsetY

      // 映射到设备逻辑分辨率
      const x = Math.round(relativeX / actualW * targetW)
      const y = Math.round(relativeY / actualH * targetH)

      // 越界检查
      finalX = Math.max(0, Math.min(targetW, x))
      finalY = Math.max(0, Math.min(targetH, y))
    }

    const msg = JSON.stringify({
      type: 'touch',
      id,
      seq,
      client_ts_ms: clientTsMs,
      action,
      x: finalX,
      y: finalY,
      w: targetW,
      h: targetH
    })

    const bufferedBefore = inputChannel.bufferedAmount
    inputChannel.send(msg)
    if (controlEventCallback) {
      controlEventCallback({
        type: 'touch',
        id,
        seq,
        client_ts_ms: clientTsMs,
        action,
        x: finalX,
        y: finalY,
        w: targetW,
        h: targetH
      })
    }
    const bufferedAfter = inputChannel.bufferedAmount
    if (action !== 2 || seq % 30 === 0 || bufferedAfter > 65536) {
      debugInfo('[TouchTrace] dc-send', {
        seq,
        action,
        id,
        x: finalX,
        y: finalY,
        w: targetW,
        h: targetH,
        clientTsMs,
        bufferedBefore,
        bufferedAfter
      })
    }
  }

  function sendScroll(clientX, clientY, scrollH, scrollV, rotatedCoord = null) {
    if (viewOnly) return
    debugLog('[sendScroll] called', 'inputChannel:', inputChannel?.readyState, 'scrollH:', scrollH, 'scrollV:', scrollV)
    if (!inputChannel || inputChannel.readyState !== 'open') {
      debugWarn('[sendScroll] blocked: channel not open, state:', inputChannel?.readyState)
      return false
    }
    const activeEl = (isWebCodecsActive.value && canvasElementGetter) ? canvasElementGetter() : (videoElementGetter ? videoElementGetter() : null)
    if (!activeEl) {
      debugWarn('[sendScroll] blocked: no active media element')
      return false
    }
    const videoW = activeEl.videoWidth || activeEl.width || DEVICE_W.value
    const videoH = activeEl.videoHeight || activeEl.height || DEVICE_H.value
    if (!videoW || !videoH) {
      debugWarn('[sendScroll] blocked: no valid dimensions', videoW, videoH)
      return false
    }

    const seq = ++touchSeq
    const clientTsMs = Date.now()

    const isDefaultLandscape = DEVICE_W.value > DEVICE_H.value
    const isVideoLandscape = videoW > videoH
    const isRotated = isVideoLandscape !== isDefaultLandscape
    const targetW = isRotated ? DEVICE_H.value : DEVICE_W.value
    const targetH = isRotated ? DEVICE_W.value : DEVICE_H.value

    let finalX, finalY

    if (rotatedCoord && rotatedCoord.isRotated) {
      const x = Math.round(rotatedCoord.x / videoW * targetW)
      const y = Math.round(rotatedCoord.y / videoH * targetH)
      finalX = Math.max(0, Math.min(targetW, x))
      finalY = Math.max(0, Math.min(targetH, y))
    } else {
      const rect = activeEl.getBoundingClientRect()
      const clientW = rect.width
      const clientH = rect.height

      const videoRatio = videoW / videoH
      const clientRatio = clientW / clientH

      let actualW, actualH, offsetX, offsetY
      if (clientRatio > videoRatio) {
        actualH = clientH
        actualW = clientH * videoRatio
        offsetX = (clientW - actualW) / 2
        offsetY = 0
      } else {
        actualW = clientW
        actualH = clientW / videoRatio
        offsetX = 0
        offsetY = (clientH - actualH) / 2
      }

      const relativeX = clientX - rect.left - offsetX
      const relativeY = clientY - rect.top - offsetY

      const x = Math.round(relativeX / actualW * targetW)
      const y = Math.round(relativeY / actualH * targetH)

      finalX = Math.max(0, Math.min(targetW, x))
      finalY = Math.max(0, Math.min(targetH, y))
    }

    const msg = JSON.stringify({
      type: 'inject_scroll',
      seq,
      client_ts_ms: clientTsMs,
      x: finalX,
      y: finalY,
      w: targetW,
      h: targetH,
      scroll_h: scrollH,
      scroll_v: scrollV
    })

    debugInfo('[ScrollTrace] dc-send', {
      seq,
      x: finalX,
      y: finalY,
      w: targetW,
      h: targetH,
      scrollH,
      scrollV
    })
    inputChannel.send(msg)
    if (controlEventCallback) {
      controlEventCallback({
        type: 'inject_scroll',
        seq,
        client_ts_ms: clientTsMs,
        x: finalX,
        y: finalY,
        w: targetW,
        h: targetH,
        scroll_h: scrollH,
        scroll_v: scrollV
      })
    }
    return true
  }

  function requestScreenshot() {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        message_type: 'screenshot_request',
        device_id: deviceId
      }))
    }
  }

  let clipboardCallback = null
  function onClipboard(callback) {
    clipboardCallback = callback
  }

  function setClipboard(text, options = false) {
    if (viewOnly) return false
    const normalized = typeof options === 'boolean' ? { paste: options } : (options || {})
    if (clipboardChannel && clipboardChannel.readyState === 'open') {
      clipboardChannel.send(JSON.stringify({
        type: 'set_clipboard',
        text,
        paste: Boolean(normalized.paste),
        source: normalized.source || 'local',
        suppress_broadcast: Boolean(normalized.suppressBroadcast)
      }))
      return true
    }
    if (ws?.readyState === WebSocket.OPEN) {
      sendInjectData('clipboard', { type: 'set_clipboard', text, paste: Boolean(normalized.paste) })
      return true
    }
    return false
  }

  function getClipboard() {
    if (viewOnly) return false
    if (clipboardChannel && clipboardChannel.readyState === 'open') {
      clipboardChannel.send(JSON.stringify({
        type: 'get_clipboard'
      }))
      return true
    }
    if (ws?.readyState === WebSocket.OPEN) {
      sendInjectData('clipboard', { type: 'get_clipboard' })
      return true
    }
    return false
  }

  let screenshotCallback = null

  function onScreenshot(callback) {
    screenshotCallback = callback
  }

  function handleScreenshot(data) {
    if (screenshotCallback) {
      screenshotCallback(data)
    }
  }

  function createAdbSessionChannel(options) {
    return openTerminalSession({ peer: pc, socket: ws, deviceId, sessions: terminalSessions, ...options })
  }

  let fileChannel = null
  const fileChannelReady = ref(false)
  let fileChannelCallback = null

  function onFileChannelMessage(callback) {
    fileChannelCallback = callback
  }

  function setupFileChannel(channel) {
    channel.onopen = () => {
      debugLog('[FileChannel] DataChannel OPEN')
      fileChannelReady.value = true
    }
    channel.onmessage = (evt) => {
      if (fileChannelCallback) {
        fileChannelCallback(evt.data)
      }
    }
    channel.onclose = () => {
      debugLog('[FileChannel] DataChannel CLOSED')
      fileChannelReady.value = false
    }
    channel.onerror = (e) => {
      console.error('[FileChannel] DataChannel Error:', e)
      fileChannelReady.value = false
    }
  }

  function sendFileChannelCmd(cmd) {
    if (!fileChannel || fileChannel.readyState !== 'open') {
      console.warn('[DataChannel] sendFileChannelCmd failed: fileChannel is not open')
      return false
    }
    fileChannel.send(JSON.stringify(cmd))
    return true
  }

  function sendFileChannelChunk(arrayBuffer) {
    if (!fileChannel || fileChannel.readyState !== 'open') {
      console.warn('[DataChannel] sendFileChannelChunk failed: fileChannel is not open')
      return false
    }
    if (fileChannel.bufferedAmount > 512 * 1024) {
      return false // 发送缓冲大于 512KB 触发流控挂起
    }
    try {
      fileChannel.send(arrayBuffer)
      return true
    } catch (e) {
      console.error('[DataChannel] Error in sendFileChannelChunk:', e)
      return false
    }
  }

  function getFileChannelBufferedAmount() {
    return fileChannel ? fileChannel.bufferedAmount : 0
  }

  async function startCameraStreaming() {
    debugLog('[Camera] startCameraStreaming() called, camera option:', options.camera)
    if (!options.camera || !cameraSupport.value) {
      if (!cameraSupport.value) {
        debugWarn('[Camera] Intercepted camera streaming: device does not support camera')
      }
      return
    }
    stopCameraStreaming()

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const errMsg = '由于浏览器安全限制，摄像头注入功能仅支持在安全上下文 (HTTPS 或 localhost) 下使用。请使用 HTTPS 部署，或在本地开发环境下测试。'
      console.error('[WebRTC] ' + errMsg)
      alert(errMsg)
      return
    }

    debugLog('[WebRTC] Requesting local camera stream...')
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { 
          width: 640, 
          height: 480, 
          frameRate: 30,
          facingMode: { ideal: "environment" }
        }
      })
      debugLog('[WebRTC] Local camera stream acquired')
    } catch (err) {
      console.error('[WebRTC] Failed to acquire camera:', err)
      alert('获取摄像头权限失败: ' + err.message)
      return
    }

    const video = document.createElement('video')
    video.autoplay = true
    video.playsInline = true
    video.muted = true
    video.srcObject = cameraStream
    
    try {
      await video.play()
    } catch (e) {
      console.warn('[WebRTC] Offscreen camera video play() failed:', e)
    }

    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 480
    const ctx = canvas.getContext('2d')

    cameraIntervalId = setInterval(() => {
      if (!cameraChannel || cameraChannel.readyState !== 'open') {
        stopCameraStreaming()
        return
      }

      ctx.drawImage(video, 0, 0, 640, 480)
      canvas.toBlob((blob) => {
        if (!blob || !cameraChannel || cameraChannel.readyState !== 'open') return
        const reader = new FileReader()
        reader.onload = () => {
          if (cameraChannel && cameraChannel.readyState === 'open') {
            cameraChannel.send(reader.result)
          }
        }
        reader.readAsArrayBuffer(blob)
      }, 'image/jpeg', 0.6)
    }, 1000 / 30)
  }

  function stopCameraStreaming() {
    if (cameraIntervalId) {
      clearInterval(cameraIntervalId)
      cameraIntervalId = null
    }
    if (cameraStream) {
      try {
        cameraStream.getTracks().forEach(track => track.stop())
      } catch (e) {}
      cameraStream = null
    }
    debugLog('[WebRTC] Camera streaming stopped and tracks released')
  }

  function cleanupConnection() {
    pendingCandidates = []
    signalingReady.value = false
    for (const session of terminalSessions.values()) session.close()
    terminalSessions.clear()
    stopCameraStreaming()
    if (webcodecsRenderer) {
      webcodecsRenderer.stop()
      webcodecsRenderer = null
      isWebCodecsActive.value = false
    }
    if (pc) {
      pc.close()
      pc = null
    }
    const video = videoElementGetter ? videoElementGetter() : null
    if (video) {
      video.srcObject = null
    }
    videoStream = null
    cleanupAudioPlayback()
    if (ws) {
      const socket = ws
      ws = null
      socket.close()
    }
    if (fileChannel) {
      try { fileChannel.close() } catch(e) {}
      fileChannel = null
    }
    fileChannelReady.value = false
    terminalSessions.clear()
    status.value = 'disconnected'

    if (webrtcObj) {
      webrtcObj._adbInstance = null
      webrtcObj._adbTransport = null
      webrtcObj._adbRawConnection = null
      webrtcObj._adbActiveSocketsCount = 0
    }
  }

  function disconnect() {
    reconnectEnabled = false
    connectionGeneration += 1
    clearReconnectTimer()
    cleanupConnection()
  }

  onUnmounted(() => {
    disconnect()
  })

  // 设置获取视频元素的函数 (由组件调用)
  function setVideoGetter(getter) {
    videoElementGetter = getter
  }

  // 设置获取 Canvas 元素的函数 (WebCodecs 极速锁相模式)
  function setCanvasGetter(getter) {
    canvasElementGetter = getter
  }

  function sendInjectText(text, inputMethod) {
    if (viewOnly) return
    if (!inputChannel || inputChannel.readyState !== 'open') {
      console.warn('[DataChannel] sendInjectText failed: inputChannel is not open')
      return false
    }
    const eventObj = keyboardTextEvent(text, inputMethod)
    const msg = JSON.stringify(eventObj)
    inputChannel.send(msg)
    if (controlEventCallback) {
      controlEventCallback(eventObj)
    }
    return true
  }

  function sendInjectKeycode(action, keycode, repeat = 0, meta = 0) {
    if (viewOnly) return
    if (!inputChannel || inputChannel.readyState !== 'open') {
      console.warn('[DataChannel] sendInjectKeycode failed: inputChannel is not open')
      return false
    }
    console.log('[DataChannel] Sending inject_keycode:', { action, keycode, repeat, meta })
    const eventObj = {
      type: 'inject_keycode',
      action,
      keycode,
      repeat,
      meta
    }
    const msg = JSON.stringify(eventObj)
    inputChannel.send(msg)
    if (controlEventCallback) {
      controlEventCallback(eventObj)
    }
    return true
  }

  let frameSizeCallback = null
  function onFrameSize(cb) {
    frameSizeCallback = cb
  }

  function onControlEvent(cb) {
    controlEventCallback = cb
  }

  webrtcObj = {
    status,
    signalingReady,
    onControlEvent,
    onFrameSize,
    error,
    audioMuted,
    audioError,
    onAudioFrame,
    startAudioForwarding,
    stopAudioForwarding,
    cameraSupport,
    agentVersion,
    isWebCodecsActive,
    setVideoGetter,
    setCanvasGetter,
    connect,
    disconnect,
    sendTouch,
    sendScroll,
    requestScreenshot,
    onScreenshot,
    sendCommand,
    executeCommand,
    onCommandResult,
    sendInjectData,
    createAdbSessionChannel,
    getVideoStats,
    resetStats,
    setAudioMuted,
    toggleAudioMuted,
    onClipboard,
    setClipboard,
    getClipboard,
    sendInjectText,
    sendInjectKeycode,
    fileChannelReady,
    onFileChannelMessage,
    sendFileChannelCmd,
    sendFileChannelChunk,
    getFileChannelBufferedAmount
  }

  return webrtcObj
}
