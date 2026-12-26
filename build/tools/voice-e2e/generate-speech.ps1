# 生成 12 条离线合成语音 WAV（16kHz / 单声道 / 16bit），只用 Windows 自带 System.Speech（SAPI），不联网。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File generate-speech.ps1
# 产出：同目录下 speech-01.wav ... speech-12.wav（与 manifest.json 的 speech 列表对应）。
# 中英混合句拆成中文（Huihui）/英文（Zira）分段合成，再拼成一个 WAV。

Add-Type -AssemblyName System.Speech

$outDir = Join-Path $PSScriptRoot 'fixtures'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$outDir = (Resolve-Path $outDir).Path

$zhVoice = 'Microsoft Huihui Desktop'
$enVoice = 'Microsoft Zira Desktop'

$items = @(
    @{ id = 'speech-01'; segments = @(@{ lang = 'zh'; text = '打开工作区。' }) },
    @{ id = 'speech-02'; segments = @(@{ lang = 'zh'; text = '今天天气怎么样？' }) },
    @{ id = 'speech-03'; segments = @(@{ lang = 'zh'; text = '帮我记一下这件事。' }) },
    @{ id = 'speech-04'; segments = @(@{ lang = 'zh'; text = '明天下午三点半开会。' }) },
    @{ id = 'speech-05'; segments = @(@{ lang = 'zh'; text = '二零二六年十二月二十六日。' }) },
    @{ id = 'speech-06'; segments = @(@{ lang = 'zh'; text = '把预算改成五千二百元。' }) },
    @{ id = 'speech-07'; segments = @(
            @{ lang = 'zh'; text = '把' },
            @{ lang = 'en'; text = 'README' },
            @{ lang = 'zh'; text = '更新一下。' }
        ) },
    @{ id = 'speech-08'; segments = @(
            @{ lang = 'zh'; text = '检查' },
            @{ lang = 'en'; text = 'cargo test' },
            @{ lang = 'zh'; text = '的结果。' }
        ) },
    @{ id = 'speech-09'; segments = @(
            @{ lang = 'zh'; text = '打开' },
            @{ lang = 'en'; text = 'GitHub' },
            @{ lang = 'zh'; text = '看看最新的' },
            @{ lang = 'en'; text = 'issue' },
            @{ lang = 'zh'; text = '。' }
        ) },
    @{ id = 'speech-10'; segments = @(@{ lang = 'zh'; text = '请帮我把这个文件夹里超过二十四小时的临时文件清理掉。' }) },
    @{ id = 'speech-11'; segments = @(@{ lang = 'zh'; text = '明天上午十点提醒我给客户发一份包含报价单和项目进度的邮件。' }) },
    @{ id = 'speech-12'; segments = @(@{ lang = 'zh'; text = '把今天听到的会议内容整理成一份清单，列出负责人和完成时间。' }) }
)

function New-SegmentWav([string]$text, [string]$voiceName, [string]$path) {
    $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try {
        $synth.SelectVoice($voiceName)
        $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
            16000,
            [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
            [System.Speech.AudioFormat.AudioChannel]::Mono)
        $synth.SetOutputToWaveFile($path, $fmt)
        $synth.Speak($text)
    } finally {
        $synth.Dispose()
    }
}

function Get-PcmBytes([string]$path) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $i = 12
    while ($i + 8 -le $bytes.Length) {
        $id = [System.Text.Encoding]::ASCII.GetString($bytes, $i, 4)
        $len = [BitConverter]::ToUInt32($bytes, $i + 4)
        if ($id -eq 'data') {
            $pcm = New-Object byte[] $len
            [Array]::Copy($bytes, $i + 8, $pcm, 0, $len)
            return , $pcm
        }
        $i += 8 + $len + ($len % 2)
    }
    throw "no data chunk: $path"
}

function Write-Wav16kMono([string]$path, [byte[]]$pcm) {
    $fs = [System.IO.File]::Create($path)
    try {
        $bw = New-Object System.IO.BinaryWriter($fs)
        $bw.Write([System.Text.Encoding]::ASCII.GetBytes('RIFF'))
        $bw.Write([uint32](36 + $pcm.Length))
        $bw.Write([System.Text.Encoding]::ASCII.GetBytes('WAVE'))
        $bw.Write([System.Text.Encoding]::ASCII.GetBytes('fmt '))
        $bw.Write([uint32]16)
        $bw.Write([uint16]1)
        $bw.Write([uint16]1)
        $bw.Write([uint32]16000)
        $bw.Write([uint32]32000)
        $bw.Write([uint16]2)
        $bw.Write([uint16]16)
        $bw.Write([System.Text.Encoding]::ASCII.GetBytes('data'))
        $bw.Write([uint32]$pcm.Length)
        $bw.Write($pcm)
        $bw.Flush()
    } finally {
        $fs.Dispose()
    }
}

$gap = New-Object byte[] 4800  # 150ms 静音间隔

foreach ($item in $items) {
    $pcm = New-Object System.Collections.Generic.List[byte]
    foreach ($seg in $item.segments) {
        $voice = if ($seg.lang -eq 'en') { $enVoice } else { $zhVoice }
        $tmp = Join-Path $env:TEMP ("voice-e2e-seg-" + [guid]::NewGuid().ToString('N') + ".wav")
        try {
            New-SegmentWav -text $seg.text -voiceName $voice -path $tmp
            $part = Get-PcmBytes $tmp
            if ($pcm.Count -gt 0) { $pcm.AddRange($gap) }
            $pcm.AddRange($part)
        } finally {
            Remove-Item -Force -ErrorAction SilentlyContinue $tmp
        }
    }
    $outPath = Join-Path $outDir ($item.id + '.wav')
    Write-Wav16kMono -path $outPath -pcm $pcm.ToArray()
    Write-Host ("{0}.wav  {1} bytes" -f $item.id, (Get-Item $outPath).Length)
}

Write-Host ("speech fixtures written to {0}" -f $outDir)
