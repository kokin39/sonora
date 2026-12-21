# Sonora P2P

Reproductor de audio local para importar archivos propios y pasarlos directamente a otro dispositivo, con una estética original inspirada en los reproductores clásicos. No usa Spotify, YouTube ni servicios para extraer música.

## Requisitos

- Node.js 20 o posterior.
- Un navegador actualizado con WebRTC y Web Audio (Chrome, Firefox, Edge o Safari).

## Ejecutar en un solo equipo

```sh
npm install
npm run dev
```

Abre la dirección local que muestra Vite, normalmente `http://localhost:5173`. La aplicación y la biblioteca local funcionan en ese equipo. Los archivos importados se guardan en IndexedDB del navegador y no se leen carpetas automáticamente.

## Probar entre dos equipos de la misma red

1. Conecta ambos a la misma Wi‑Fi o red local. En el equipo anfitrión, ejecuta `npm run dev` y permite conexiones entrantes a los puertos TCP `5173` y `8787` en el firewall.
2. En el segundo equipo abre `http://IP-LOCAL-DEL-ANFITRIÓN:5173`. `localhost` en el segundo equipo no apunta al anfitrión.
3. En el equipo que publica, importa los archivos. Marca **Compartir** en las pistas que autorizas o activa **Publicar automáticamente al importar** antes de importar canciones.
4. En el otro equipo, abre **Explorar** y escribe al menos dos caracteres. Los resultados aparecen mientras escribes; pulsa **Escuchar** junto a una pista.
5. Sonora conecta los dispositivos, recibe la canción y la guarda en la biblioteca local. Luego intenta reproducirla; si el navegador bloquea el inicio, pulsa **Reproducir**.

El catálogo incluye solo usuarios conectados a la misma instancia de señalización. Si la red no permite llegar al servidor en el puerto `8787`, ni las búsquedas ni las conexiones funcionarán. Se usa el servicio público STUN de Google para ayudar a encontrar rutas de red; la conexión LAN puede depender del navegador y de la configuración de red.

## Probar desde el celular y la laptop

1. Abre la misma URL pública de Sonora en ambos dispositivos.
2. En el celular, importa el archivo desde **Importar música**. Descargarlo a la carpeta Descargas no lo importa automáticamente en Sonora.
3. En **Biblioteca**, activa **Compartir** para esa pista o, antes de importar, activa **Publicar automáticamente al importar**. Deja Sonora abierta y conectada. Los archivos `.opus` se aceptan; la reproducción depende de que el navegador pueda decodificar ese formato.
4. En la laptop, abre **Explorar** y escribe parte del nombre, por ejemplo `AUD-20261130`. El resultado aparece mientras escribes; pulsa **Escuchar** para recibirla y reproducirla sin pasar por **Conexiones**.

La biblioteca del teléfono y la de la laptop son independientes; recibir una pista crea una copia local en el segundo dispositivo. Si el celular cierra o suspende la página, su catálogo puede desaparecer. La búsqueda solo muestra pistas que están compartidas y cuyo dueño permanece conectado.

## Más escuchadas de la semana

El inicio muestra hasta diez pistas públicas con más reproducciones reportadas en los últimos siete días. Solo cuentan reproducciones de pistas que están compartidas mientras su dueño está conectado. El conteo vive en la memoria del servidor y se borra cuando el servicio se reinicia o se duerme; para conservar un ranking semanal entre reinicios hace falta almacenamiento persistente.

## Probar por internet

El servidor de señalización incluido no es un servicio público ni crea una dirección accesible desde internet por sí solo. Para usarlo remotamente:

1. Despliega este proyecto en un servidor Node.js con dirección pública.
2. Ejecuta `npm install`, `npm run build` y `npm start` en el servidor.
3. Termina HTTPS/WSS en un proxy inverso y reenvía las peticiones HTTP y WebSocket de la misma dirección al puerto `8787`. Ambos usuarios deben abrir la aplicación por HTTPS y usar esa misma instancia de señalización.
4. Abre el puerto de señalización del proxy y, si tu plataforma lo permite, configura TURN para que WebRTC pueda retransmitir cuando la NAT o el firewall no permitan una conexión directa.

La señalización debe estar disponible para ambos pares y para las búsquedas del catálogo. STUN por sí solo no garantiza conexiones detrás de todas las NAT, redes móviles o firewalls; este MVP no incluye servidor TURN. En esas redes una conexión remota puede fallar. No se debe mostrar como conectada hasta que el canal P2P esté establecido.

## Permisos y límites

- Importar requiere una selección explícita. Al marcar **Compartir**, el nombre y tamaño de esa pista se vuelven públicos para cualquier usuario conectado a la misma instancia de señalización mientras el dueño siga en línea. Quitar la marca la retira del catálogo.
- **Publicar automáticamente al importar** es una preferencia local, desactivada inicialmente; al activarla, solo las próximas importaciones quedan compartidas. Las pistas ya existentes no se publican retroactivamente.
- El contenido se envía únicamente después de que otra persona pulse **Escuchar** en una pista pública (o **Recibir** en una conexión manual). Quitar la marca revoca nuevas solicitudes; una transferencia que ya empezó puede haber enviado algunos fragmentos.
- El servidor mantiene en memoria un índice temporal de nombres y tamaños publicados, además de los conteos de reproducción. No persiste el catálogo ni recibe, guarda o retransmite los archivos de audio.
- El catálogo identifica a cada usuario por su código aleatorio de 12 caracteres. Al pulsar **Escuchar**, el receptor solicita una pista que el dueño ya publicó; Sonora acepta automáticamente esa conexión específica y transfiere solo la pista solicitada. Las invitaciones manuales por código aún requieren aceptación en **Conexiones**.
- El dueño de cada archivo es responsable de compartir únicamente contenido propio o para el cual tenga autorización.
- Límite de transferencia: 500 MB por archivo. El navegador debe tener espacio libre suficiente para conservar la biblioteca local y la copia recibida.
- La disponibilidad de reproducción depende de los formatos de audio compatibles con el navegador.
- El código aleatorio identifica el dispositivo mientras su sesión esté conectada. Las invitaciones manuales por código aún deben aceptarse o rechazarse; las solicitudes desde el catálogo se aceptan solo para una pista que el dueño publicó explícitamente.
