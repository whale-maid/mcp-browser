@echo off
rem dsh credential vault - simple TUI (terminal user interface). Double-click this file.
rem ASCII-only on purpose (cmd reads .cmd as ANSI).
rem Two stores on one desk: site logins (sites.json) and API tokens (tokens.json).
chcp 65001 >nul
rem Give the console a sane default size (the TUI fits any size, but this is nicer to read).
mode con: cols=100 lines=32 >nul 2>&1
node "%~dp0vault-ui.mjs" %*
if errorlevel 1 pause
