const WebSocket = require('ws');
const WSS = require('ws').Server;

const PORT = 8082;
const wss = new WSS({ port: PORT });

console.log("🚀 Serverul de Statistici a pornit pe portul 8082");

function pornesteServerul() {
    console.log("Se conectează la Kraken (Ticker PF_XBTUSD)...");
    const ws = new WebSocket('wss://futures.kraken.com/ws/v1');

    ws.on('open', function open() {
        console.log('✅ Conexiune reușită cu Kraken pentru Statistici');
        ws.send(JSON.stringify({
            "event": "subscribe",
            "feed": "ticker",
            "product_ids": ["PF_XBTUSD"]
        }));
    });

    ws.on('message', function incoming(data) {
        try {
            const mesaj = JSON.parse(data.toString());
            // Filtrăm doar datele de tip "ticker"
            if (mesaj.feed === 'ticker') {
                wss.clients.forEach(client => {
                    if (client.readyState === WebSocket.OPEN) {
                        client.send(data.toString());
                    }
                });
            }
        } catch (e) {}
    });

    ws.on('close', function() {
        console.log('⚠️ Reconectare în 3 secunde...');
        setTimeout(pornesteServerul, 3000);
    });

    ws.on('error', function(err) {
        ws.terminate();
    });
}

pornesteServerul();