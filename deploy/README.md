# Blue-green deployment on Synology

This setup keeps the reverse proxy running while the inactive application container is rebuilt. The stable local endpoint remains **NAS address, port 3002**, preserving the existing Docker-published port and Synology reverse-proxy destination. TLS remains terminated by Synology; Nginx only proxies HTTP on the Docker network.

## One-time migration

The first migration can cause one short interruption while the existing application container releases host port 3002 and the stable proxy takes it over. The public hostname and DSM reverse-proxy destination do not need to change.

1. Back up the existing `community-playlist-auth-data` Docker volume before changing the deployment.
2. Keep the existing `.env` file in this directory. Retain `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, remove the retired `SPOTIFY_CLIENT_ID`, and set `INVIDIOUS_BASE_URL` to the public HTTPS URL of the Invidious instance used by the overlays.
3. Copy the updated repository files to the NAS, including `docker-compose.yml` and the `deploy/` directory.
4. From the existing deployment directory, run `docker-compose down --remove-orphans`. The old service is no longer present in the new Compose file, so it is an orphan; the `--remove-orphans` flag is required to stop and remove that old container and release host port 3002. This deliberately causes the one-time interruption. Do **not** add `-v`; the existing authorization volume must be retained.

   If you already attempted to start the new slots and Compose reports `community-playlist-auth` as an orphan while the proxy fails to bind port 3002, remove that specific old container explicitly:
   ```sh
   docker stop community-playlist-auth
   docker rm community-playlist-auth
   docker-compose up -d proxy
   ```
   The last command starts the stable proxy after the old container releases the port. These commands do not remove the named data volume.
5. Start the initial blue slot and proxy:
   ```sh
   docker-compose up -d auth-blue proxy
   ```
6. Confirm `http://NAS_ADDRESS:3002/healthz` returns `{"status":"ok"}`.
7. Leave the DSM Reverse Proxy public HTTPS hostname, certificate, and destination unchanged. It should continue forwarding to the NAS address on port **3002**.

The named data volume is deliberately retained as `community-playlist-auth-data`. Do not run `docker-compose down -v`; that would delete authorization data.

## Normal updates

From the repository directory on the NAS:

```sh
sh deploy/update.sh
```

The script builds and starts the inactive slot, waits for its health endpoint, atomically changes the upstream file, gracefully reloads Nginx, and then stops the previous application. If the new slot fails its health check or Nginx validation, the current slot continues serving traffic and the script exits without switching.

Run the script again for the next update; it alternates blue and green automatically. Set `COMPOSE=docker-compose` or `HEALTH_TIMEOUT_SECONDS=180` if your NAS needs a longer health-check window.

## Rollback

The previous slot's image is retained. Run `sh deploy/rollback.sh` to start that slot, wait for its health check, switch the proxy, and stop the current slot. The script does not rebuild the previous image.

## Runtime behavior and limits

- The stable Nginx proxy owns the existing published host port 3002 and remains running during normal application updates.
- Blue and green expose application port 3000 only on the Docker network; neither publishes a host port.
- Each generated upstream block declares Docker's embedded DNS resolver (`127.0.0.11`) directly inside the upstream. This is required for Nginx's upstream `resolve` parameter; container IP changes are refreshed every 10 seconds.
- Dynamic upstream resolution requires Nginx **1.27.3 or newer**. The repository's `nginx:stable-alpine` image satisfies this requirement; check the running proxy with `docker-compose exec proxy nginx -v`.
- The app exposes `/healthz` for readiness checks. The auth service also validates each submitted public/unlisted YouTube playlist through `INVIDIOUS_BASE_URL`; the OBS browser source must be able to reach that same endpoint for playlist lookup and audio playback.
- The old container receives SIGTERM only after the proxy reload; the Node server stops accepting new connections and lets in-flight requests finish.
- Signup/OAuth sessions are saved in the existing encrypted authorization vault, so a replacement container can restore sessions across restarts.
- The two application slots share the existing data volume. The update script sends public traffic to only one slot at a time. Do not manually expose both application containers or run two update scripts concurrently.
- This is zero-downtime for the domain's HTTP entry point during normal updates, but it cannot make external OAuth providers or clients immune to their own network failures. The one-time proxy migration is the only planned interruption.
