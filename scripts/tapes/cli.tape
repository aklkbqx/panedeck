Output "docs/assets/cli.mp4"

Require panedeck

Set Shell "bash"
Set FontFamily "JetBrains Mono"
Set FontSize 18
Set Width 1320
Set Height 600
Set Framerate 20
Set Padding 24
Set LineHeight 1.15
Set CursorBlink false
Set TypingSpeed 35ms
Set Theme { "name": "PaneDeckObsidian", "black": "#12141a", "red": "#d48c86", "green": "#7bb395", "yellow": "#caa278", "blue": "#80a6c8", "magenta": "#caa278", "cyan": "#80a6c8", "white": "#f4f5f7", "brightBlack": "#384052", "brightRed": "#d48c86", "brightGreen": "#7bb395", "brightYellow": "#caa278", "brightBlue": "#80a6c8", "brightMagenta": "#caa278", "brightCyan": "#80a6c8", "brightWhite": "#ffffff", "background": "#090a0c", "foreground": "#f4f5f7", "selectionBackground": "#212530", "cursor": "#caa278" }

Hide
Type 'export PS1="\[\e[38;2;202;162;120m\]$(printf "\342\235\257")\[\e[0m\] "' Enter
Type "clear" Enter
Sleep 300ms
Show

Type "panedeck status" Enter
Sleep 2.6s

Hide
Type "clear" Enter
Sleep 200ms
Show

Type "panedeck displays" Enter
Sleep 1.6s

Type "panedeck mode split" Enter
Sleep 1.2s

Type "panedeck brightness 75" Enter
Sleep 1.2s

Type "panedeck vcp set 0x04 1" Enter
Sleep 2.4s
