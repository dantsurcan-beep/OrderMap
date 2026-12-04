const WebSocket = require('ws');
const WSS = require('ws').Server;

const PORT = 8081;
const wss = new WSS({ port: PORT });

console.log("🚀 Serverul Order Flow a pornit pe portul 8081");

function pornesteServerul() {
    console.log("Se conectează la Kraken Futures pentru fluxul de ordine...");
    const ws = new WebSocket('wss://futures.kraken.com/ws/v1');

    ws.on('open', function open() {
        console.log('✅ Conexiune reușită cu Kraken (Order Flow / Trades)');
        ws.send(JSON.stringify({
            "event": "subscribe",
            "feed": "trade",
            "product_ids": ["PF_XBTUSD"]
        }));
    });

    ws.on('message', function incoming(data) {
        try {
            const mesaj = JSON.parse(data.toString());
            
            // Verificăm dacă mesajul conține tranzacții (trade sau trades)
            let listaTranzactii = [];
            if (mesaj.feed === 'trade' && Array.isArray(mesaj.trade)) {
                listaTranzactii = mesaj.trade;
            } else if (mesaj.feed === 'trade' && Array.isArray(mesaj.trades)) {
                listaTranzactii = mesaj.trades;
            } else if (mesaj.price && mesaj.qty) {
                // Dacă vine ca obiect direct
                listaTranzactii = [mesaj];
            }

            listaTranzactii.forEach(trade => {
                const payload = {
                    price: trade.price,
                    qty: trade.qty,
                    side: trade.side || (trade.type === 'buy' ? 'buy' : 'sell'),
                    time: trade.time || Date.now() / 1000
                };

                wss.clients.forEach(client => {
                    if (client.readyState === WebSocket.OPEN) {
                        client.send(JSON.stringify(payload));
                    }
                });
            });
        } catch (e) {}
    });

    ws.on('close', function() {
        console.log('⚠️ Reconectare Order Flow în 3 secunde...');
        setTimeout(pornesteServerul, 3000);
    });

    ws.on('error', function(err) {
        ws.terminate();
    });
}

pornesteServerul();