const WebSocket = require('ws');
const WSS = require('ws').Server;

const PORT = 8080;
const wss = new WSS({ port: PORT });

console.log("🚀 Serverul Harta Ordinelor a pornit pe portul 8080");

function pornesteHarta() {
    console.log("Se conectează la Kraken Futures pentru Hartă (PF_XBTUSD)...");
    const ws = new WebSocket('wss://futures.kraken.com/ws/v1');

    ws.on('open', function open() {
        console.log('✅ Conexiune reușită cu Kraken pentru Hartă');
        ws.send(JSON.stringify({
            "event": "subscribe",
            "feed": "book",
            "product_ids": ["PF_XBTUSD"]
        }));
    });

    ws.on('message', function incoming(data) {
        try {
            const mesaj = JSON.parse(data.toString());
            
            // Trimitem datele de ordin book spre pagina web a hărții
            wss.clients.forEach(client => {
                if (client.readyState === WebSocket.OPEN) {
                    client.send(JSON.stringify(mesaj));
                }
            });
        } catch (e) {}
    });

    ws.on('close', function() {
        console.log('⚠️ Reconectare Harta în 3 secunde...');
        setTimeout(pornesteHarta, 3000);
    });

    ws.on('error', function(err) {
        ws.terminate();
    });
}

pornesteHarta();