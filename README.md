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
3. En ambos equipos importa archivos manualmente. El dueño marca **Compartir** solo junto a las pistas que autoriza.
4. Marca **Compartir** solo en las pistas que quieres publicar. Su nombre y tamaño aparecerán en el catálogo para cualquier usuario conectado a esta misma señalización.
5. En **Buscar canciones**, escribe parte del nombre. Pulsa **Conectar** junto a un resultado y acepta la invitación en el dispositivo que publica la pista.
6. Cuando se conecten, pulsa **Recibir** junto a la pista. El audio viaja directamente por WebRTC y se guarda en la biblioteca local del receptor; no se comparte automáticamente.

El catálogo incluye solo usuarios conectados a la misma instancia de señalización. Si la red no permite llegar al servidor en el puerto `8787`, ni las búsquedas ni las conexiones funcionarán. Se usa el servicio público STUN de Google para ayudar a encontrar rutas de red; la conexión LAN puede depender del navegador y de la configuración de red.

## Probar por internet

El servidor de señalización incluido no es un servicio público ni crea una dirección accesible desde internet por sí solo. Para usarlo remotamente:

1. Despliega este proyecto en un servidor Node.js con dirección pública.
2. Ejecuta `npm install`, `npm run build` y `npm start` en el servidor.
3. Termina HTTPS/WSS en un proxy inverso y reenvía las peticiones HTTP y WebSocket de la misma dirección al puerto `8787`. Ambos usuarios deben abrir la aplicación por HTTPS y usar esa misma instancia de señalización.
4. Abre el puerto de señalización del proxy y, si tu plataforma lo permite, configura TURN para que WebRTC pueda retransmitir cuando la NAT o el firewall no permitan una conexión directa.

La señalización debe estar disponible para ambos pares y para las búsquedas del catálogo. STUN por sí solo no garantiza conexiones detrás de todas las NAT, redes móviles o firewalls; este MVP no incluye servidor TURN. En esas redes una conexión remota puede fallar. No se debe mostrar como conectada hasta que el canal P2P esté establecido.

## Permisos y límites

- Importar requiere una selección explícita. Al marcar **Compartir**, el nombre y tamaño de esa pista se vuelven públicos para cualquier usuario conectado a la misma instancia de señalización mientras el dueño siga en línea. Quitar la marca la retira del catálogo.
- El contenido se envía únicamente después de que el otro dispositivo pulse **Recibir**. Quitar la marca revoca nuevas solicitudes; una transferencia que ya empezó puede haber enviado algunos fragmentos.
- El servidor mantiene en memoria un índice temporal de nombres y tamaños publicados, solo mientras sus dueños estén conectados. No persiste el catálogo ni recibe, guarda o retransmite los archivos de audio.
- El catálogo identifica a cada usuario por su código aleatorio de 12 caracteres. Cualquiera en la misma instancia puede buscar las pistas y enviar una invitación; el dueño debe aceptar la conexión antes de que pueda solicitar la descarga.
- El dueño de cada archivo es responsable de compartir únicamente contenido propio o para el cual tenga autorización.
- Límite de transferencia: 500 MB por archivo. El navegador debe tener espacio libre suficiente para conservar la biblioteca local y la copia recibida.
- La disponibilidad de reproducción depende de los formatos de audio compatibles con el navegador.
- El código aleatorio identifica el dispositivo mientras su sesión esté conectada; cualquiera que lo conozca puede enviar una invitación. La persona receptora debe aceptar o rechazar cada solicitud.
