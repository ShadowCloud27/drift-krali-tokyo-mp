# Drift Kralı: Tokyo Ultimate — Multiplayer Relay Server

Node.js + `ws` tabanlı oda (room) relay sunucusu. Oyun tek dosya HTML olarak çevrimdışı da çalışır; bu sunucu isteğe bağlı çevrimiçi bileşendir.

## Çalıştırma (yerel)

```bash
npm install
node multiplayer-server.mjs          # ws://localhost:8800
# veya
MP_PORT=9000 node multiplayer-server.mjs
```

Durum: `GET http://localhost:8800/status`

## Render'a dağıtım

1. Bu repoyu GitHub'da fork/clone et (zaten `ShadowCloud27/drift-krali-tokyo-mp`).
2. Render dashboard → **New → Web Service** → GitHub reposunu seç.
   - Runtime: Node
   - Build command: `npm install`
   - Start command: `node multiplayer-server.mjs`
   - Plan: Free (veya Starter)
   - Region: Oregon (veya en yakın)
3. Environment variables (isteğe bağlı): `MP_PORT` Render otomatik port atar; Render'ın `PORT` değişkenini de okumak için sunucu `MP_PORT` veya `PORT` kullanır. Şu an sunucu `MP_PORT` (varsayılan 8800) okur; Render için `MP_PORT` yerine Render'ın sağladığı `PORT` değerini de desteklemek isterseniz `MP_PORT=$PORT` şeklinde bir env var ekleyin.
4. Deploy sonrası URL: `https://<servis>.onrender.com` → istemci adresi `wss://<servis>.onrender.com`.

> Render API token'ı `services.read_write` yetkisi olmadan otomatik servis oluşturma mümkün değildir; servisi yukarıdaki adımlarla panelden oluşturun. Oluşturduktan sonra `Drift_Krali_Tokyo_Ultimate.html` içindeki ÇOK OYUNCULU ekranından adresi girin veya `?mp=wss://...` ile açın.

## Protokol

Bağlantı: `ws(s)://host:port/?room=NAME&name=ALIAS&car=s13&color=%23c1121f`

Sunucu → istemci: `welcome`, `join`, `leave`, `snap` (10 Hz), `chat`, `pong`, `rooms`, `error`, `rules`, `race`, `raceEnd`.
İstemci → sunucu: `state` (max 50 msg/s, doğrulanır + sınırlanır), `chat` (max 1/700 ms, 120 karakter), `ping`, `rooms`, `rules`, `race`.

## Yetkili doğrulama

- Dünya sınırları ±830, hız ≤92 m/s, drift ≤90°, y ≤80.
- Anti-teleport: ardışık konumlar arası mesafe hız × süre + 8 m ile sınırlı.
- Puan mesaj başına ≤25 (birikimli değil, eklenebilir).
- Sohbet 120 karakter / 700 ms; HTML ayıklama.
- Oda kurucusu (en uzun süreli oyuncu) oda kurallarını değiştirir.

## Lisans

MIT (ws bağımlılığı MIT).