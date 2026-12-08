const MAP_TILE_SOURCES = {
    opentopo: {
        label: 'OpenTopoMap',
        url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
        options: { maxZoom: 17, attribution: '&copy; OpenTopoMap' }
    },
    maptiler: {
        label: 'MapTiler Outdoor',
        url: key => `https://api.maptiler.com/maps/outdoor-v4/{z}/{x}/{y}@2x.png?key=${key}`,
        options: {
            tileSize: 512,
            zoomOffset: -1,
            maxZoom: 19,
            attribution: '<a href="https://www.maptiler.com/copyright/" target="_blank">&copy; MapTiler</a> <a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>'
        }
    },
    osm: {
        label: 'OpenStreetMap',
        url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        options: { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }
    },
    basemap: {
        label: 'Basemap.at Standard',
        url: 'https://mapsneu.wien.gv.at/basemap/geolandbasemap/normal/google3857/{z}/{y}/{x}.png',
        options: {
            maxZoom: 20,
            attribution: '<a href="https://basemap.at/" target="_blank">&copy; basemap.at</a> (Standard)'
        }
    },
    basemap_grau: {
        label: 'Basemap.at Grau',
        url: 'https://mapsneu.wien.gv.at/basemap/bmapgrau/normal/google3857/{z}/{y}/{x}.png',
        options: {
            maxZoom: 20,
            attribution: '<a href="https://basemap.at/" target="_blank">&copy; basemap.at</a> (Grau)'
        }
    },
    bev: {
        label: 'BEV ÖK',
        url: 'https://maps.bev.gv.at/tiles/karte/{z}/{x}/{y}.png',
        options: {
            maxZoom: 16,
            attribution: '&copy; <a href="https://www.bev.gv.at/" target="_blank">BEV</a>'
        },
        detailMaxZoom: 15
    },
    swisstopo: {
        label: 'SwissTopo',
        url: 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg',
        options: {
            maxZoom: 18,
            attribution: '&copy; <a href="https://www.swisstopo.admin.ch/" target="_blank">swisstopo</a>'
        },
        detailMaxZoom: 16,
        detailDefault: true
    },
    sat_esri: {
        label: 'Esri Satellite',
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        options: { maxZoom: 19, attribution: '&copy; Esri' }
    },
    sat_maptiler: {
        label: 'MapTiler Hybrid',
        url: key => `https://api.maptiler.com/maps/hybrid-v4/{z}/{x}/{y}.jpg?key=${key}`,
        options: {
            tileSize: 512,
            zoomOffset: -1,
            maxZoom: 19,
            attribution: '<a href="https://www.maptiler.com/copyright/" target="_blank">&copy; MapTiler</a> <a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>'
        }
    },
    sat_google: {
        label: 'Google Satellite',
        url: 'https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
        options: { maxZoom: 20, attribution: '&copy; Google' }
    }
};

async function loadMapTilerKey() {
    const response = await fetch('./config.js');
    if (!response.ok) throw new Error(`Kartenkonfiguration konnte nicht geladen werden (HTTP ${response.status})`);
    const configText = await response.text();
    return configText.match(/MAPTILER_KEY\s*=\s*['"]([^'"]+)['"]/)?.[1] || '';
}

function createDetailLayer(source, url, detailState, layerKey) {
    const layer = L.tileLayer(url, source.options);
    if (!source.detailMaxZoom) return layer;

    const originalCreateTile = layer.createTile.bind(layer);
    layer.createTile = (coords, done) => {
        if (!detailState.enabledByLayer[layerKey] || coords.z > source.detailMaxZoom) {
            return originalCreateTile(coords, done);
        }

        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 256;
        const context = canvas.getContext('2d');
        canvas.dataset.tileMode = 'detail';
        let remaining = 4;
        let failed = false;
        for (let row = 0; row < 2; row++) {
            for (let column = 0; column < 2; column++) {
                const image = new Image();
                image.crossOrigin = 'anonymous';
                image.onload = () => {
                    context.drawImage(image, column * 128, row * 128, 128, 128);
                    remaining--;
                    if (!remaining) done(failed ? new Error('Detailkachel konnte nicht vollständig geladen werden') : null, canvas);
                };
                image.onerror = () => {
                    failed = true;
                    remaining--;
                    if (!remaining) done(new Error('Detailkachel konnte nicht vollständig geladen werden'), canvas);
                };
                image.src = url
                    .replace('{z}', coords.z + 1)
                    .replace('{x}', coords.x * 2 + column)
                    .replace('{y}', coords.y * 2 + row);
            }
        }
        return canvas;
    };
    return layer;
}

export async function createSharedMap({ container, providerSelect, detailControl, zoomDisplay }) {
    let maptilerKey = '';
    let configurationWarning = '';
    try {
        maptilerKey = await loadMapTilerKey();
        if (!maptilerKey) configurationWarning = 'MAPTILER_KEY fehlt in config.js.';
    } catch (error) {
        configurationWarning = error.message;
    }
    const map = L.map(container, { center: [47.1, 10.2], zoom: 7, zoomControl: true });
    const detailState = {
        enabledByLayer: Object.fromEntries(
            Object.entries(MAP_TILE_SOURCES).map(([key, source]) => [key, source.detailDefault === true])
        )
    };
    const layers = {};

    Object.entries(MAP_TILE_SOURCES).forEach(([key, source]) => {
        const url = typeof source.url === 'function' ? source.url(maptilerKey) : source.url;
        layers[key] = createDetailLayer(source, url, detailState, key);
        const option = new Option(source.label, key);
        if (typeof source.url === 'function' && !maptilerKey) {
            option.disabled = true;
            option.title = configurationWarning;
        }
        providerSelect.add(option);
    });

    const initialLayer = 'opentopo';
    layers[initialLayer].addTo(map);
    providerSelect.value = initialLayer;
    const detailLabel = detailControl.closest('label');
    const updateDetailControl = source => {
        const detailEnabled = detailState.enabledByLayer[providerSelect.value] === true;
        detailControl.disabled = !source.detailMaxZoom;
        detailControl.checked = detailEnabled;
        detailControl.title = source.detailMaxZoom
            ? `Eine Zoomstufe feinere Kacheln bis Zoom ${source.detailMaxZoom}`
            : 'Für diese Kartenquelle nicht verfügbar';
        detailLabel.hidden = !source.detailMaxZoom;
    };
    updateDetailControl(MAP_TILE_SOURCES[initialLayer]);

    providerSelect.addEventListener('change', () => {
        Object.values(layers).forEach(layer => {
            if (map.hasLayer(layer)) map.removeLayer(layer);
        });
        const source = MAP_TILE_SOURCES[providerSelect.value];
        layers[providerSelect.value].addTo(map);
        updateDetailControl(source);
        if (source.bounds) {
            map.fitBounds(source.bounds);
        } else if (['basemap', 'basemap_grau'].includes(providerSelect.value)
            && !L.latLngBounds([46.3, 9.4], [49.1, 17.2]).contains(map.getCenter())) {
            map.setView([47.6, 14.1], 7);
        } else if (providerSelect.value === 'swisstopo'
            && !L.latLngBounds([45.7, 5.8], [47.9, 10.7]).contains(map.getCenter())) {
            map.setView([46.8, 8.2], 7);
        } else if (providerSelect.value === 'bev'
            && !L.latLngBounds([46.3, 9.4], [49.1, 17.2]).contains(map.getCenter())) {
            map.setView([47.6, 14.1], 7);
        }
    });

    detailControl.addEventListener('change', () => {
        detailState.enabledByLayer[providerSelect.value] = detailControl.checked;
        layers[providerSelect.value].redraw();
    });
    map.on('zoomend', () => {
        if (zoomDisplay) zoomDisplay.textContent = String(map.getZoom());
    });
    if (zoomDisplay) zoomDisplay.textContent = String(map.getZoom());

    return { map, layers, providerSelect, detailControl, configurationWarning };
}
