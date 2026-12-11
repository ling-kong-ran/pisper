; 此区段在 Tauri 的 WebView2 区段之前运行，不接管上游安装、签名和退出码处理。
; 使用系统语言；此时 MUI 尚未声明语言常量，1033/2052 为 NSIS 语言 ID。
!ifdef PISPER_OFFLINE_INSTALLER
LangString pisperMissingWebView2 1033 "Microsoft WebView2 Runtime is missing. Pisper needs it to display its interface.$\r$\n$\r$\nThis offline package includes the dependency and will install it locally. No speech model is being downloaded."
LangString pisperMissingWebView2 2052 "检测到缺少 Microsoft WebView2 运行时，Pisper 需要它来显示界面。$\r$\n$\r$\n当前为完整离线包，将使用内置依赖安装，无需联网，也不会下载语音模型。"
; 升级已有 WebView2 时的安装详情；$2 是升级前的版本，$4 是升级后的版本。
LangString pisperUpgradingWebView2 1033 "Updating Microsoft WebView2 Runtime $2 with the version in this offline package…"
LangString pisperUpgradingWebView2 2052 "正在用离线包里的版本更新 Microsoft WebView2 运行时 $2…"
LangString pisperWebView2Upgraded 1033 "Microsoft WebView2 Runtime updated: $2 → $4"
LangString pisperWebView2Upgraded 2052 "Microsoft WebView2 运行时已更新：$2 → $4"
LangString pisperWebView2Current 1033 "Microsoft WebView2 Runtime $4 is already up to date."
LangString pisperWebView2Current 2052 "Microsoft WebView2 运行时 $4 已是最新，无需更新。"
LangString pisperWebView2NotUpgraded 1033 "Microsoft WebView2 Runtime was not updated (administrator approval was declined); Pisper keeps using $2."
LangString pisperWebView2NotUpgraded 2052 "未更新 Microsoft WebView2 运行时（没有同意管理员权限），Pisper 继续使用 $2。"
Var PisperWebView2WasMissing
!else
LangString pisperMissingWebView2 1033 "Microsoft WebView2 Runtime is missing. Pisper needs it to display its interface.$\r$\n$\r$\nThis standard package will download and install it from Microsoft. No speech model is being downloaded.$\r$\n$\r$\nFor an offline PC, cancel and get the full offline package (*-offline-setup.exe) from https://github.com/ling-kong-ran/pisper/releases/latest on another PC."
LangString pisperMissingWebView2 2052 "检测到缺少 Microsoft WebView2 运行时，Pisper 需要它来显示界面。$\r$\n$\r$\n当前为普通包，将联网从微软下载并安装此依赖，不是下载语音模型。$\r$\n$\r$\n如果本机无法联网，请取消，在其他电脑从 https://github.com/ling-kong-ran/pisper/releases/latest 下载完整离线包（*-offline-setup.exe）后拷贝安装。"
!endif

Section "-Pisper prerequisites"
  Push $0
  Push $1
  ${If} ${RunningX64}
    ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${Else}
    ReadRegStr $0 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    !ifdef PISPER_OFFLINE_INSTALLER
      ; 随后 Tauri 的区段会用随包安装程序装上它，安装阶段就不必再升级一次。
      StrCpy $PisperWebView2WasMissing 1
    !endif
    SetDetailsView show
    DetailPrint "$(pisperMissingWebView2)"
    ; 无人值守模式保留安装详情，不弹出需要人工确认的窗口。
    ${GetOptions} $CMDLINE "/P" $1
    ${If} ${Errors}
      IfSilent pisper_prerequisites_done
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "$(pisperMissingWebView2)" IDOK pisper_prerequisites_done
      Pop $1
      Pop $0
      Abort
    ${EndIf}
  ${EndIf}
  pisper_prerequisites_done:
  Pop $1
  Pop $0
SectionEnd

; 升级和卸载时清掉旧文件；离线包经 offline.nsh 包含本文件，同样生效。
!include "${__FILEDIR__}\cleanup.nsh"

!ifdef PISPER_OFFLINE_INSTALLER
; 已经装着 WebView2 时，Tauri 只在缺失时运行随包的安装程序，而它的在线更新又依赖 Edge Update
; 联网：内网机器上的旧版本永远停在原地。离线包在安装阶段用同一份随包安装程序把它升上去
; （同一份文件，NSIS 只存一次，安装包不变大）。
; 随包的版本只有运行后才知道（安装程序带的版本信息是 Edge Update 的），所以每个 Pisper 版本只试一次：
; 记下这次的结果，重装同一个离线包、且版本没有回落时不再弹管理员确认。
; 宏在模板定义 WEBVIEW2APPGUID、WEBVIEW2INSTALLERPATH 等常量之后才展开（见 cleanup.nsh 开头）。
!macro PisperReadWebView2Version machine user newest
  ${If} ${RunningX64}
    ReadRegStr ${machine} HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${Else}
    ReadRegStr ${machine} HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${IfThen} ${machine} == "0.0.0.0" ${|} StrCpy ${machine} "" ${|}
  ReadRegStr ${user} HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${IfThen} ${user} == "0.0.0.0" ${|} StrCpy ${user} "" ${|}
  ; 整机版和当前用户版都在时，按较新的那个算。
  StrCpy ${newest} ${machine}
  ${If} ${newest} == ""
    StrCpy ${newest} ${user}
  ${ElseIf} ${user} != ""
    ${VersionCompare} ${user} ${newest} $R9
    ${IfThen} $R9 = 1 ${|} StrCpy ${newest} ${user} ${|}
  ${EndIf}
!macroend

!macro PisperUpgradeWebView2
  ${If} $UpdateMode <> 1
  ${AndIf} $PisperWebView2WasMissing <> 1
  ${AndIfNot} ${Silent}
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $R9
    !insertmacro PisperReadWebView2Version $0 $1 $2
    StrCpy $3 "run"
    ${If} $2 == ""
      StrCpy $3 ""
    ${Else}
      ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" "WebView2UpdatedBy"
      ${If} $4 == "${VERSION}"
        ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" "WebView2UpdatedTo"
        ${VersionCompare} $2 $4 $R9
        ; 不低于这个离线包上次装出来的版本：已经试过了。
        ${IfThen} $R9 <> 2 ${|} StrCpy $3 "" ${|}
      ${EndIf}
    ${EndIf}
    ${If} $3 == "run"
      DetailPrint "$(pisperUpgradingWebView2)"
      File "/oname=$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"
      ClearErrors
      ${If} $0 != ""
        ; 整机版只有以管理员身份运行时才会被升级；不提权只会另装一份当前用户版。
        ExecShellWait "runas" "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" "/silent /install" SW_HIDE
      ${Else}
        ExecWait '"$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" /silent /install'
      ${EndIf}
      ${If} ${Errors}
        StrCpy $3 "declined"
      ${EndIf}
      Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
      !insertmacro PisperReadWebView2Version $0 $1 $4
      ${If} $3 == "declined"
        DetailPrint "$(pisperWebView2NotUpgraded)"
      ${Else}
        ${VersionCompare} $4 $2 $R9
        ${If} $R9 = 1
          DetailPrint "$(pisperWebView2Upgraded)"
        ${Else}
          DetailPrint "$(pisperWebView2Current)"
        ${EndIf}
        WriteRegStr SHCTX "${MANUPRODUCTKEY}" "WebView2UpdatedBy" "${VERSION}"
        WriteRegStr SHCTX "${MANUPRODUCTKEY}" "WebView2UpdatedTo" $4
      ${EndIf}
    ${EndIf}
    Pop $R9
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend
!endif
