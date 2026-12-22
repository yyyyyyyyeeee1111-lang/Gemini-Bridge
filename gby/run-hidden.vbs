' 以隐藏窗口方式后台运行 GBY 额度监控（node.exe 不出现在任务栏）
' 用法: wscript.exe //nologo "D:\Projects\GBY\tools\run-hidden.vbs"
Set sh = CreateObject("WScript.Shell")
sh.Run """C:\Program Files\nodejs\node.exe"" ""D:\Projects\GBY\tools\gby-quota-monitor.mjs""", 0, False
