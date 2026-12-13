@echo off
setlocal

dotnet run --project "%~dp0src\Tombola.Api\Tombola.Api.csproj" -- importer "%~dp0exemples\lots ABP.csv" --remplacer --perdants-par-gagnant 2
exit /b %ERRORLEVEL%
