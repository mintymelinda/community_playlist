export function createTwitchRefreshCoordinator({ post, saveVault, clientId, clientSecret }) {
  const inFlight = new Map();

  return async function refresh(record) {
    let pending = inFlight.get(record.id);
    if (!pending) {
      pending = (async () => {
        const token = await post('https://id.twitch.tv/oauth2/token', {
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'refresh_token',
          refresh_token: record.twitch.refreshToken
        }, 15000);
        if (!token.access_token) throw new Error('Twitch did not return an access token.');

        record.twitch = {
          accessToken: token.access_token,
          refreshToken: token.refresh_token || record.twitch.refreshToken,
          expiresAt: Date.now() + Number(token.expires_in || 14400) * 1000
        };
        await saveVault();

        return {
          access_token: record.twitch.accessToken,
          refresh_token: record.twitch.refreshToken,
          expires_in: Number(token.expires_in || 14400),
          scope: token.scope || []
        };
      })();
      inFlight.set(record.id, pending);
    }

    try {
      return await pending;
    } finally {
      if (inFlight.get(record.id) === pending) inFlight.delete(record.id);
    }
  };
}
