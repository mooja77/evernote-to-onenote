Name "Evernote to OneNote"
InstallDir "$LOCALAPPDATA\Programs\EvernoteToOneNote-Windows"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetDatablockOptimize on
SetOverwrite off
ShowInstDetails show
ShowUninstDetails show

!include "x64.nsh"
!include "FileFunc.nsh"
!include "$%E2O_NSIS_MANIFEST%"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\EvernoteToOneNote-Windows"
!define MARKER ".evernote-to-onenote-windows"
!define UNINSTALLER "Uninstall Evernote to OneNote.exe"
!define START_LINK "Evernote to OneNote (Windows).lnk"

Var Mode
Var Owned

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

!macro Stop Text
  SetErrorLevel 1
  MessageBox MB_ICONSTOP "${Text}" /SD IDOK
  Abort
!macroend

!macro CheckDirectory Directory
  System::Call 'kernel32::GetFileAttributesW(w "${Directory}") i.r1'
  ${If} $1 != -1
    IntOp $1 $1 & 0x410
    ${If} $1 <> 0x10
      !insertmacro Stop "Evernote to OneNote needs a regular folder. It cannot use ${Directory}."
    ${EndIf}
  ${EndIf}
!macroend

!macro CheckFileAbsent File
  System::Call 'kernel32::GetFileAttributesW(w "${File}") i.r1'
  ${If} $1 != -1
    !insertmacro Stop "Setup left an existing file in place: ${File}."
  ${EndIf}
!macroend

!macro RemoveFile File
  ${If} ${FileExists} "${File}"
    ClearErrors
    Delete "${File}"
    ${If} ${Errors}
      !insertmacro Stop "Close Evernote to OneNote and try again. A program file is still in use."
    ${EndIf}
  ${EndIf}
!macroend

!macro Ownership Prefix
Function ${Prefix}CheckOwnership
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .r0, p 0) i.r1'
  ${If} $1 = 0
  ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
    !insertmacro Stop "Choose a shorter folder path for Evernote to OneNote."
  ${EndIf}
  StrCpy $INSTDIR $0
  ${GetRoot} "$INSTDIR" $2
  ${If} $2 == ""
  ${OrIf} $INSTDIR == $2
  ${OrIf} $INSTDIR == "$2\"
    !insertmacro Stop "Choose a folder for Evernote to OneNote."
  ${EndIf}
  StrCpy $0 "$INSTDIR"
  ${Do}
    !insertmacro CheckDirectory "$0"
    ${GetParent} "$0" $0
  ${LoopUntil} $0 == ""
  StrCpy $Owned ""
  ClearErrors
  FileOpen $0 "$INSTDIR\${MARKER}" r
  ${IfNot} ${Errors}
    FileReadUTF16LE $0 $Owned
    FileClose $0
  ${EndIf}
FunctionEnd
!macroend

!insertmacro Ownership ""
!insertmacro Ownership "un."

Function .onInit
  ${IfNot} ${RunningX64}
    !insertmacro Stop "This setup needs 64-bit Windows with support for x64 apps."
  ${EndIf}
  SetShellVarContext current
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/PORTABLE" $1
  ${IfNot} ${Errors}
    StrCpy $Mode "portable"
  ${Else}
    StrCpy $Mode "installed"
  ${EndIf}
  Call CheckOwnership
  StrCpy $0 "$LOCALAPPDATA\Programs\EvernoteToOneNote-Windows"
  ${If} $Mode == "portable"
  ${AndIf} $INSTDIR == $0
    !insertmacro Stop "Choose a separate folder for a portable copy of Evernote to OneNote."
  ${ElseIf} $Mode == "installed"
  ${AndIf} $INSTDIR != $0
    !insertmacro Stop "Evernote to OneNote Setup uses its own folder."
  ${EndIf}
  ${If} $Owned != "Evernote to OneNote:$Mode:$INSTDIR"
    ${DirState} "$INSTDIR" $0
    ${If} $0 == 1
    ${OrIf} ${FileExists} "$INSTDIR\${MARKER}"
      !insertmacro Stop "This folder already contains files. Setup has left them in place. Choose an empty folder for a portable copy."
    ${EndIf}
  ${EndIf}
FunctionEnd

Section
  !insertmacro CheckPayloadDirectories
  ${If} $Owned == "Evernote to OneNote:$Mode:$INSTDIR"
  ${AndIf} ${FileExists} "$INSTDIR\${UNINSTALLER}"
    ClearErrors
    ExecWait '"$INSTDIR\${UNINSTALLER}" /S /UPGRADE _?=$INSTDIR' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      !insertmacro Stop "Close Evernote to OneNote and run Setup again."
    ${EndIf}
    Delete "$INSTDIR\${UNINSTALLER}"
  ${EndIf}
  !insertmacro CheckPayloadFiles
  SetOutPath "$INSTDIR"
  ClearErrors
  FileOpen $0 "$INSTDIR\${MARKER}" w
  FileWriteUTF16LE $0 "Evernote to OneNote:$Mode:$INSTDIR"
  FileClose $0
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  ${If} ${Errors}
    !insertmacro Stop "Setup could not write to the Evernote to OneNote folder."
  ${EndIf}

  DetailPrint "Copying Evernote to OneNote..."
  ClearErrors
  File /r "$%E2O_NSIS_PAYLOAD%\*"
  ${If} ${Errors}
    !insertmacro Stop "Setup could not copy every file. Close Evernote to OneNote and run Setup again."
  ${EndIf}

  SetOutPath "$INSTDIR"
  ${If} $Mode == "portable"
    CreateShortcut "$INSTDIR\${START_LINK}" "$INSTDIR\${PRODUCT_FILENAME}.exe"
  ${Else}
    CreateShortcut "$SMPROGRAMS\${START_LINK}" "$INSTDIR\${PRODUCT_FILENAME}.exe"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Evernote to OneNote (Windows Setup)"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
    WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
    ${IfNot} ${Silent}
      ExecShell "open" "$INSTDIR\${PRODUCT_FILENAME}.exe"
    ${EndIf}
  ${EndIf}
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Call un.CheckOwnership
  ${If} $Owned == "Evernote to OneNote:portable:$INSTDIR"
    StrCpy $Mode "portable"
  ${ElseIf} $Owned == "Evernote to OneNote:installed:$INSTDIR"
    StrCpy $Mode "installed"
  ${Else}
    !insertmacro Stop "This is not an Evernote to OneNote Setup folder. Its files have been left in place."
  ${EndIf}
  !insertmacro CheckPayloadDirectories
  ${GetParameters} $3
  ClearErrors
  ${GetOptions} $3 "/UPGRADE" $0
  ${IfNot} ${Errors}
    SetOutPath "$TEMP"
    !insertmacro RemovePayload
    Return
  ${EndIf}
  SetOutPath "$TEMP"
  !insertmacro RemovePayload
  ${If} $Mode == "installed"
    Delete "$SMPROGRAMS\${START_LINK}"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ${Else}
    Delete "$INSTDIR\${START_LINK}"
  ${EndIf}
  Delete "$INSTDIR\${UNINSTALLER}"
SectionEnd
