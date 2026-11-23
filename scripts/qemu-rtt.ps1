# Run a board firmware (the very ELF you would flash) in QEMU and show its RTT output, the way
# `probe-rs run` would on the real board. Use it before touching hardware.
#
#   powershell -File scripts/qemu-rtt.ps1 -Elf <path-to-elf> [-Seconds 20] [-Until 'VERDICT'] [-Icount 2]
#
# How: QEMU's built-in GDB server stands in for the debug probe. This script speaks the GDB remote
# protocol to it, finds `_SEGGER_RTT` with llvm-nm, and every poll halts the CPU, copies new bytes
# out of up-channel 0, advances the channel's read offset (so the firmware never sees a full buffer),
# and resumes. At the end it reports where the CPU was, which names the function a hang sits in.
#
# Machine: `netduinoplus2` is an STM32F405 (Cortex-M4) with flash at 0x0800_0000 and 128 KiB of RAM
# at 0x2000_0000, so both the blue-pill (F103) and black-pill (F401) images load unchanged.
# What it does NOT model: the F1/F4 clock tree (RCC), so code that waits for a clock to become ready
# can hang here and still work on the board. SysTick runs from the F405 core clock (168 MHz) whatever
# the firmware believes, so one kernel tick is shorter in emulated time than on the board; every
# timing the kernel reports is in ticks, which stays consistent.
#
# -Icount N makes QEMU execute one instruction per 2^N ns of emulated time, so runs are
# deterministic (`sleep=off`: an idle `wfi` jumps straight to the next timer event instead of
# waiting in host time, which would make every run different). N = 2 gives ~12 000 instructions per tick, close to the 8 000 cycles per tick of a
# blue pill at 8 MHz. 0 disables icount (fast, but tick timing then depends on the host).
param(
    [Parameter(Mandatory = $true)][string]$Elf,
    [string]$Machine = 'netduinoplus2',
    [int]$Seconds = 20,
    [string]$Until = '',
    [int]$Icount = 2,
    [int]$Port = 3339,
    [string]$Qemu = 'C:\Program Files\qemu\qemu-system-arm.exe',
    [string]$Nm = 'llvm-nm',
    # Optional post-mortem: save `-DumpBytes` bytes of target memory starting at symbol
    # `-DumpSymbol` to file `-DumpFile` once the run ends (e.g. DEFAULT_ARENA, to see how deep
    # each task's stack went: the arena starts zeroed and stacks grow down).
    [string]$DumpSymbol = '',
    [int]$DumpBytes = 0,
    [string]$DumpFile = ''
)

$ErrorActionPreference = 'Stop'
$Elf = (Resolve-Path $Elf).Path

# --- symbols --------------------------------------------------------------------------------
$symbols = & $Nm -n --defined-only $Elf 2>$null | ForEach-Object {
    $p = $_ -split '\s+', 3
    if ($p.Count -eq 3) { [pscustomobject]@{ Addr = [Convert]::ToUInt32($p[0], 16); Kind = $p[1]; Name = $p[2] } }
}
$rttSym = $symbols | Where-Object { $_.Name -eq '_SEGGER_RTT' } | Select-Object -First 1
if (-not $rttSym) { throw "no _SEGGER_RTT symbol in $Elf (does the firmware call rtt_init_print!?)" }
$rtt = $rttSym.Addr
$code = $symbols | Where-Object { $_.Kind -match '^[tTW]$' }
function Get-SymbolAt([uint32]$addr) {
    $best = $null
    foreach ($s in $code) { if ($s.Addr -le $addr) { $best = $s } else { break } }
    if ($best) { '{0}+0x{1:x}' -f $best.Name, ($addr - $best.Addr) } else { '?' }
}

# --- QEMU -------------------------------------------------------------------------------------
$qemuArgs = @('-M', $Machine, '-nographic', '-monitor', 'none', '-serial', 'none',
              '-gdb', "tcp:127.0.0.1:$Port", '-kernel', $Elf)
if ($Icount -gt 0) { $qemuArgs += @('-icount', "shift=$Icount,sleep=off") }
$qemuProc = Start-Process -FilePath $Qemu -ArgumentList $qemuArgs -NoNewWindow -PassThru

# --- GDB remote protocol ----------------------------------------------------------------------
$client = $null
for ($i = 0; $i -lt 50 -and -not $client; $i++) {
    try { $client = New-Object System.Net.Sockets.TcpClient('127.0.0.1', $Port) } catch { Start-Sleep -Milliseconds 100 }
}
if (-not $client) { $qemuProc.Kill(); throw "could not connect to QEMU's GDB server on port $Port" }
$stream = $client.GetStream()
$stream.ReadTimeout = 5000
$ascii = [System.Text.Encoding]::ASCII

function Send-Raw([string]$s) { $b = $ascii.GetBytes($s); $stream.Write($b, 0, $b.Length) }
function Send-Packet([string]$body) {
    $sum = 0; foreach ($c in $ascii.GetBytes($body)) { $sum = ($sum + $c) % 256 }
    Send-Raw ('$' + $body + '#' + $sum.ToString('x2'))
}
function Read-Packet {
    # Skip acks until '$', collect to '#', eat the two checksum characters, then ack.
    do { $c = $stream.ReadByte(); if ($c -lt 0) { throw 'GDB connection closed' } } while ($c -ne 36)
    $sb = New-Object System.Text.StringBuilder
    while (($c = $stream.ReadByte()) -ne 35) { [void]$sb.Append([char]$c) }
    [void]$stream.ReadByte(); [void]$stream.ReadByte()
    Send-Raw '+'
    $sb.ToString()
}
function Invoke-Gdb([string]$body) { Send-Packet $body; Read-Packet }
function Read-Mem([uint32]$addr, [int]$len) {
    $out = New-Object System.Collections.Generic.List[byte]
    while ($len -gt 0) {
        $n = [Math]::Min($len, 512)
        $hex = Invoke-Gdb ('m{0:x},{1:x}' -f $addr, $n)
        if ($hex.StartsWith('E')) { throw ('memory read failed at 0x{0:x}: {1}' -f $addr, $hex) }
        for ($i = 0; $i -lt $hex.Length; $i += 2) { $out.Add([Convert]::ToByte($hex.Substring($i, 2), 16)) }
        $addr += $n; $len -= $n
    }
    , $out.ToArray()
}
function Read-U32([uint32]$addr) { [BitConverter]::ToUInt32((Read-Mem $addr 4), 0) }
function Write-U32([uint32]$addr, [uint32]$v) {
    $hex = -join ([BitConverter]::GetBytes($v) | ForEach-Object { $_.ToString('x2') })
    [void](Invoke-Gdb ('M{0:x},4:{1}' -f $addr, $hex))
}
function Stop-Target { $stream.WriteByte(3); [void](Read-Packet) }   # Ctrl-C -> stop reply
function Resume-Target { Send-Packet 'c' }                           # reply comes only at the next stop
function Get-Pc {
    $regs = Invoke-Gdb 'g'
    $pcHex = $regs.Substring(15 * 8, 8)
    [BitConverter]::ToUInt32([byte[]]@(0, 2, 4, 6 | ForEach-Object { [Convert]::ToByte($pcHex.Substring($_, 2), 16) }), 0)
}

[void](Invoke-Gdb '?')   # QEMU halts the CPU when a debugger attaches; this is the stop reply

# --- RTT polling ------------------------------------------------------------------------------
# rtt-target control block: id[16], max_up, max_down, then up channels of
# { name, buffer, size, write, read, flags } (u32 each). Up channel 0 starts at +24.
$up0 = $rtt + 24
$output = New-Object System.Text.StringBuilder
$seenId = $false
$deadline = (Get-Date).AddSeconds($Seconds)
$stopReason = 'time limit'
Resume-Target
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 50
    Stop-Target
    if (-not $seenId) {
        # The block is filled in by rtt_init_print!, so it is empty until the firmware gets there.
        $seenId = $ascii.GetString((Read-Mem $rtt 10)) -eq 'SEGGER RTT'
    }
    if ($seenId) {
        $buf = Read-U32 ($up0 + 4); $size = Read-U32 ($up0 + 8)
        $wr = Read-U32 ($up0 + 12); $rd = Read-U32 ($up0 + 16)
        if ($wr -ne $rd -and $size -gt 0) {
            $bytes = if ($wr -gt $rd) { Read-Mem ($buf + $rd) ($wr - $rd) }
                     else { (Read-Mem ($buf + $rd) ($size - $rd)) + $(if ($wr -gt 0) { Read-Mem $buf $wr } else { @() }) }
            Write-U32 ($up0 + 16) $wr
            $text = $ascii.GetString([byte[]]$bytes)
            [Console]::Write($text)
            [void]$output.Append($text)
            if ($Until -and $output.ToString().Contains($Until)) { $stopReason = "saw '$Until'"; break }
        }
    }
    Resume-Target
}
if ($stopReason -eq 'time limit') { Stop-Target }

$pc = Get-Pc
if ($DumpSymbol -and $DumpBytes -gt 0 -and $DumpFile) {
    $sym = $symbols | Where-Object { $_.Name -like "*$DumpSymbol*" } | Select-Object -First 1
    if ($sym) {
        [IO.File]::WriteAllBytes($DumpFile, [byte[]](Read-Mem $sym.Addr $DumpBytes))
        Write-Host ('--- qemu-rtt: dumped {0} bytes of {1} (0x{2:x8}) to {3}' -f $DumpBytes, $sym.Name, $sym.Addr, $DumpFile)
    } else { Write-Host "--- qemu-rtt: no symbol matching $DumpSymbol" }
}
Write-Host ''
Write-Host ('--- qemu-rtt: stopped ({0}); RTT {1}; pc = 0x{2:x8} in {3}' -f $stopReason,
    $(if ($seenId) { 'found' } else { 'NEVER initialised' }), $pc, (Get-SymbolAt $pc))
$client.Close()
if (-not $qemuProc.HasExited) { $qemuProc.Kill() }
