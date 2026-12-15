$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Get-WinRtResult($operation, [Type]$type) {
    if (!$script:asTask) {
        $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() |
            Where-Object {
                $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
                $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
            } | Select-Object -First 1
    }
    $task = $script:asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    return $task.GetAwaiter().GetResult()
}

function Select-PlayerSession($sessions, [string]$appId) {
    $matchesApp = @($sessions | Where-Object {
        $source = [string]$_.SourceAppUserModelId
        $source -eq $appId -or ($appId -in @('cloudmusic.exe','QQMusic.exe') -and
            $source -match '^[a-z]:\\' -and ($source -split '\\')[-1] -eq $appId)
    })
    if ($matchesApp.Count -eq 1) { return $matchesApp[0] }
}

function Get-PlayerSession([string]$appId) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
    if (!$script:manager) {
        $script:manager = Get-WinRtResult ($managerType::RequestAsync()) $managerType
    }
    Select-PlayerSession ($script:manager.GetSessions()) $appId
}

function Get-PlayerMedia($session) {
    if (!$session) { return @{appId=$null; state='unknown'} }
    $mediaType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties,Windows.Media.Control,ContentType=WindowsRuntime]
    $media = Get-WinRtResult ($session.TryGetMediaPropertiesAsync()) $mediaType
    $info = $session.GetPlaybackInfo()
    $state = switch ([string]$info.PlaybackStatus) {
        'Playing' { 'playing' }
        'Paused' { 'paused' }
        'Stopped' { 'idle' }
        'Closed' { 'idle' }
        default { 'unknown' }
    }
    $result = @{appId=[string]$session.SourceAppUserModelId; state=$state; title=[string]$media.Title
        artist=[string]$media.Artist; album=[string]$media.AlbumTitle}
    $timeline = $session.GetTimelineProperties()
    if ($timeline -and $timeline.EndTime -gt $timeline.StartTime) {
        $result.durationMs = [long]($timeline.EndTime - $timeline.StartTime).TotalMilliseconds
        $result.positionMs = [long]($timeline.Position - $timeline.StartTime).TotalMilliseconds
    }
    return $result
}

function Pause-ExpectedPlayer($request) {
    $session = Get-PlayerSession $request.appId
    if (!$session) { return @{accepted=$false} }
    $actual = Get-PlayerMedia $session
    $actualArtists = (@($actual.artist -split '\s*[,，、/&;；]\s*' | Sort-Object) -join '/')
    $expectedArtists = (@($request.artist -split '\s*[,，、/&;；]\s*' | Sort-Object) -join '/')
    if ($actual.state -ne 'playing' -or $actual.title -ne $request.title -or $actualArtists -ne $expectedArtists -or
        ($request.album -and $actual.album -ne $request.album)) { return @{accepted=$false} }
    if ($request.expectedMid -and (Get-QqCurrentMid $actual.title) -cne $request.expectedMid) { return @{accepted=$false} }
    $accepted = Get-WinRtResult ($session.TryPauseAsync()) ([bool])
    return @{accepted=[bool]$accepted}
}

function Get-DeclaredOrpheusCommand([string]$registered) {
    # Only reproduce a Windows-registered CloudMusic handler with a single URL argument.
    # Never evaluate the registry command string.
    $m = [regex]::Match($registered, '^\s*(?:"([^"]+\.exe)"|([^"]+?\.exe))\s+(?:(--?webcmd=)|(--?webcmd)\s+)?(?:"%[1l]"|%[1l])\s*$',
        [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (!$m.Success) { return $null }
    $exe = $m.Groups[1].Value
    if (!$exe) { $exe = $m.Groups[2].Value }
    if ($exe -notmatch '^[A-Z]:\\' -or ($exe -split '\\')[-1] -ne 'cloudmusic.exe') { return $null }
    return @{exe=$exe; option=($m.Groups[3].Value + $m.Groups[4].Value)}
}

function Get-NeteaseHandler {
    $key = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('orpheus\shell\open\command')
    if (!$key) { return $null }
    try { $registered = [Environment]::ExpandEnvironmentVariables([string]$key.GetValue('')) } finally { $key.Dispose() }
    $handler = Get-DeclaredOrpheusCommand $registered
    if ($handler -and [IO.File]::Exists($handler.exe)) { return $handler }
}

function Open-NeteaseSong([string]$id) {
    if ($id -notmatch '^[1-9][0-9]{0,15}$' -or [long]$id -gt 9007199254740991) { return @{accepted=$false} }
    $handler = Get-NeteaseHandler
    if (!$handler) { return @{accepted=$false} }
    $payload = [ordered]@{type='song'; id=[long]$id; cmd='play'; channel='webset'} | ConvertTo-Json -Compress
    $uri = 'orpheus://' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($payload))
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $handler.exe
    $start.UseShellExecute = $false
    $start.Arguments = if ($handler.option.EndsWith('=')) { $handler.option + $uri }
        else { ($handler.option + ' ' + $uri).Trim() }
    $process = [Diagnostics.Process]::Start($start)
    $process.Dispose()
    return @{accepted=$true}
}

function Get-UiaControls($root, $type) {
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
    return $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Get-VisibleButtons($root, [string[]]$names) {
    return @(Get-UiaControls $root ([System.Windows.Automation.ControlType]::Button) |
        Where-Object { !$_.Current.IsOffscreen -and $_.Current.IsEnabled -and $names -contains $_.Current.Name })
}

function Invoke-UiaButton($button) {
    $pattern = $null
    if (!$button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { return $false }
    $pattern.Invoke()
    return $true
}

function Get-OfficialQqId([string]$value) {
    $uri = $null
    if (![Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri) -or !$uri.IsDefaultPort -or
        $uri.UserInfo -or $uri.Scheme -notin @('https','http')) { return }
    if ($uri.Host -eq 'i2.y.qq.com') { $pattern = '^/a/song/([a-zA-Z0-9]{14})/?$' }
    elseif ($uri.Host -eq 'y.qq.com') { $pattern = '^/n/ryqq(?:_v2)?/songDetail/([a-zA-Z0-9]{14})/?$' }
    else { return }
    $match = [regex]::Match($uri.AbsolutePath, $pattern)
    if ($match.Success) { return $match.Groups[1].Value }
}

function Get-RowSongIds($elements) {
    foreach ($element in $elements) {
        if ($element.Current.ControlType -ne [System.Windows.Automation.ControlType]::Hyperlink) { continue }
        $value = $null
        if ($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
            Get-OfficialQqId $value.Current.Value
        }
        Get-OfficialQqId $element.Current.Name
        Get-OfficialQqId $element.Current.HelpText
    }
}

function Invoke-SongRow($root, $request) {
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $all = [System.Windows.Automation.Condition]::TrueCondition
    $rows = @(Get-UiaControls $root ([System.Windows.Automation.ControlType]::ListItem))
    $rows += @(Get-UiaControls $root ([System.Windows.Automation.ControlType]::DataItem))
    $matches = @()
    foreach ($row in $rows) {
        if ($row.Current.IsOffscreen -or !$row.Current.IsEnabled) { continue }
        $children = $row.FindAll($scope, $all)
        $names = @($children | ForEach-Object { $_.Current.Name })
        if ($names -notcontains $request.title) { continue }
        $songIds = @(Get-RowSongIds $children | Select-Object -Unique)
        if ($songIds.Count -gt 0 -and ($songIds.Count -ne 1 -or $songIds[0] -cne $request.id)) { continue }
        if ($request.album -and $names -notcontains $request.album) { continue }
        if (!$request.album -and $songIds.Count -ne 1) { continue }
        if ($names -notcontains $request.artist) {
            $artists = @($request.artist -split '\s*[,，、/&;；]\s*')
            if (@($artists | Where-Object { $names -notcontains $_ }).Count -gt 0) { continue }
        }
        if ($request.version -and $names -notcontains $request.version -and
            $request.title.IndexOf($request.version, [StringComparison]::OrdinalIgnoreCase) -lt 0 -and
            $request.album.IndexOf($request.version, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        # A container that contains multiple track rows would mix metadata from different songs.
        if (@($children | Where-Object {
            $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::ListItem -or
            $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::DataItem
        }).Count -gt 0) { continue }
        $matches += $row
    }
    if ($matches.Count -ne 1) { return $false }
    $buttons = @(Get-VisibleButtons $matches[0] @('播放','播放歌曲','播放此歌曲','Play',('播放 '+$request.title)))
    if ($buttons.Count -ne 1) { return $false }
    return Invoke-UiaButton $buttons[0]
}

function Get-QqWindow {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $windows = @([Diagnostics.Process]::GetProcessesByName('QQMusic') | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
    if ($windows.Count -eq 1) {
        return [System.Windows.Automation.AutomationElement]::FromHandle($windows[0].MainWindowHandle)
    }
}

function Get-QqCurrentMid([string]$title) {
    if (!$title) { return }
    $root = Get-QqWindow
    if (!$root) { return }
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $names = @('播放控制栏','播放控制','播放栏','Now playing bar','Playback controls')
    $conditions = [System.Windows.Automation.Condition[]]@($names | ForEach-Object {
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $_)
    })
    $condition = [System.Windows.Automation.OrCondition]::new($conditions)
    $regions = @($root.FindAll($scope, $condition) | Where-Object {
        !$_.Current.IsOffscreen -and $_.Current.ControlType -in @(
            [System.Windows.Automation.ControlType]::Group, [System.Windows.Automation.ControlType]::Pane,
            [System.Windows.Automation.ControlType]::ToolBar)
    })
    if ($regions.Count -ne 1) { return }
    $children = $regions[0].FindAll($scope, [System.Windows.Automation.Condition]::TrueCondition)
    if (@($children | Where-Object { !$_.Current.IsOffscreen -and $_.Current.Name -eq $title }).Count -eq 0) { return }
    $songIds = @(Get-RowSongIds ($children | Where-Object { !$_.Current.IsOffscreen }) | Select-Object -Unique)
    if ($songIds.Count -eq 1) { return $songIds[0] }
}

function Get-QqSearchControls($root) {
    if (!$root) { return }
    $edits = @(Get-UiaControls $root ([System.Windows.Automation.ControlType]::Edit) | Where-Object {
        !$_.Current.IsOffscreen -and $_.Current.IsEnabled -and $_.Current.Name -in @('搜索','搜索音乐','搜索歌曲','搜索框','Search')
    })
    if ($edits.Count -ne 1) { return }
    $edit = $edits[0]
    $value = $null
    if (!$edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value) -or $value.Current.IsReadOnly) {
        return
    }
    $parent = $edit
    $buttons = @()
    for ($i = 0; $i -lt 3 -and $buttons.Count -eq 0; $i++) {
        $parent = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($parent)
        if (!$parent) { break }
        $buttons = @(Get-VisibleButtons $parent @('搜索','搜索歌曲','Search'))
    }
    if ($buttons.Count -ne 1) { return }
    $invoke = $null
    if (!$buttons[0].TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) { return }
    return @{value=$value; button=$buttons[0]}
}

function Invoke-QqSong($request) {
    if (!$request.title -or !$request.artist -or $request.id -notmatch '^[a-zA-Z0-9]{14}$') { return @{accepted=$false} }
    $root = Get-QqWindow
    if (!$root) { return @{accepted=$false} }
    if (Invoke-SongRow $root $request) { return @{accepted=$true} }
    $controls = Get-QqSearchControls $root
    if (!$controls) { return @{accepted=$false} }
    $controls.value.SetValue($request.title + ' ' + $request.artist)
    if (!(Invoke-UiaButton $controls.button)) { return @{accepted=$false} }
    for ($i = 0; $i -lt 5; $i++) {
        Start-Sleep -Milliseconds 200
        if (Invoke-SongRow $root $request) { return @{accepted=$true} }
    }
    return @{accepted=$false}
}

function Test-PlayerInstalled([string]$name) {
    if (@([Diagnostics.Process]::GetProcessesByName($name)).Count -gt 0) { return $true }
    $exe = "$name.exe"
    foreach ($hive in @([Microsoft.Win32.Registry]::CurrentUser, [Microsoft.Win32.Registry]::LocalMachine)) {
        foreach ($base in @('SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths', 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths')) {
            $key = $hive.OpenSubKey("$base\$exe")
            if (!$key) { continue }
            try { $value = [Environment]::ExpandEnvironmentVariables([string]$key.GetValue('')).Trim('"') }
            finally { $key.Dispose() }
            if ([IO.Path]::GetFileName($value) -eq $exe -and [IO.File]::Exists($value)) { return $true }
        }
    }
    return $false
}

function Get-PlayerCapabilities($request) {
    $detected = $false
    $dispatch = $false
    $observation = $false
    if ($request.provider -eq 'netease') {
        $handler = $null
        try { $handler = Get-NeteaseHandler } catch {}
        $detected = [bool]$handler -or (Test-PlayerInstalled 'cloudmusic')
        $dispatch = [bool]$request.checkDispatch -and [bool]$handler
    } elseif ($request.provider -eq 'qqmusic') {
        $detected = Test-PlayerInstalled 'QQMusic'
        if ($request.checkDispatch) {
            try {
                $root = Get-QqWindow
                if ($root) {
                    $detected = $true
                    $dispatch = [bool](Get-QqSearchControls $root)
                }
            } catch {}
        }
    }
    if ($request.checkObservation) {
        try { $observation = [bool](Get-PlayerSession $request.appId) } catch {}
        if ($observation) { $detected = $true }
    }
    return @{detected=$detected; dispatch=$dispatch; observation=$observation}
}

if ($MyInvocation.InvocationName -eq '.') { return }
while ($null -ne ($line = [Console]::ReadLine())) {
    $serial = $null
    try {
        $message = $line | ConvertFrom-Json
        $serial = $message.serial
        $result = switch ($message.action) {
            'capabilities' { Get-PlayerCapabilities $message.args }
            'read' {
                $media = Get-PlayerMedia (Get-PlayerSession $message.args.appId)
                if ($message.args.includeQqId -and $media.appId -and $media.title) {
                    try { $media.nativeTrackId = Get-QqCurrentMid $media.title } catch {}
                }
                $media
            }
            'pause' { Pause-ExpectedPlayer $message.args }
            'neteasePlay' { Open-NeteaseSong $message.args.id }
            'qqPlay' { Invoke-QqSong $message.args }
            default { throw 'Unsupported action' }
        }
        $reply = @{serial=$serial; ok=$true; result=$result}
    } catch { $reply = @{serial=$serial; ok=$false} }
    [Console]::WriteLine(($reply | ConvertTo-Json -Depth 5 -Compress))
}
