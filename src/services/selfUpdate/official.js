'use strict';

// The one image the panel ever updates itself from. A constant on purpose: no
// environment variable, setting or request can point an update at another image.
module.exports = { IMAGE: 'ghcr.io/anefzaoui/minecraft-server-manager' };
