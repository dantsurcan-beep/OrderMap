@echo off
title Motoare Kraken Futures
color 0A

echo [1/3] Se porneste motorul Order Book (Port 8080)...
start "Motor Order Book" cmd /k "cd /d C:\OrderMap && node orderbook.js"

echo [2/3] Se porneste motorul Order Flow (Port 8081)...
start "Motor Order Flow" cmd /k "cd /d C:\OrderMap && node orderflow.js"

echo [3/3] Se porneste motorul Statistici (Port 8082)...
start "Motor Statistici" cmd /k "cd /d C:\OrderMap && node statistici.js"

exit