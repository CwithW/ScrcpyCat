// 每个投屏面板独立计时。高频活动只更新时刻，定时器到期再计算剩余时间。
export function createAutoSleep(onSleep) {
  let lastActivity = null
  let minutes = 0
  let timer

  function stop() {
    clearTimeout(timer)
    lastActivity = null
  }

  function check() {
    clearTimeout(timer)
    if (lastActivity === null || !minutes) return
    const remaining = lastActivity + minutes * 60000 - Date.now()
    if (remaining <= 0) {
      stop()
      onSleep(minutes)
    } else {
      // 浏览器的单次延时上限为有符号 32 位整数。
      timer = setTimeout(check, Math.min(remaining, 0x7fffffff))
    }
  }

  function activity() {
    if (lastActivity === null) return
    const now = Date.now()
    // 后台标签页恢复时，输入事件可能先于延迟的定时器到达。
    if (minutes && now - lastActivity >= minutes * 60000) check()
    else lastActivity = now
  }

  function connected() {
    // 网络自动重连不能延长空闲期限。
    if (lastActivity === null) lastActivity = Date.now()
    check()
  }

  function configure(value) {
    if (value === minutes) return
    minutes = value
    check()
  }

  return { connected, configure, activity, check, stop }
}
