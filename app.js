const myTitle = document.title;
// Text in der Titelleiste anpassen
if (isLocal) 
  { document.title = document.title + " 🛠️"; }
else
  { document.title = document.title + " 🌐"; }
document.getElementById('current-year-label').textContent = myTitle;

const COLORS = { 
    'ski': '#4f46e5', 'hike': '#b54708', 'scramble': '#d97706', 'climb': '#dc2626', 'alpine': '#0f766e',
    'bike': '#024302', 'bike+hike': '#f97316', 'trip': '#9333ea', 'unknown': '#6b7280' 
};
const ICONS_MAP = { 
    'ski': '❄️', 'piste': '🚠', 'hike': '🥾', 'scramble': '⛰️', 'climb': '🧗', 'alpine': '⛏️',
    'bike': '🚴', 'bike+hike': '🚵', 'trip': '🏛️'
};

function normalizeActivityKey(activity) {
    const key = String(activity || '').trim().toLowerCase();
    // Keep the legacy rope value as an alias for the current roped-climbing category.
    if (key === 'rope') return 'climb';
    return key;
}

let detailModeEnabled = false;
const detailModeByLayer = { bev: false, swisstopo: true };

function createDetailModeTileLayer(url, options, supportsDetailAtZoom) {
    const tileSize = 256;
    const layer = L.tileLayer(url, options);
    layer.supportsDetailAtZoom = supportsDetailAtZoom;
    const createOriginalTile = layer.createTile.bind(layer);

    layer.createTile = (coords, done) => {
        if (!detailModeEnabled || !supportsDetailAtZoom(coords.z)) {
            return createOriginalTile(coords, (error, tile) => {
                tile.dataset.tileMode = 'standard';
                tile.dataset.tileLoaded = error ? 'error' : 'true';
                tile.dataset.sourceTileCount = '1';
                done(error, tile);
            });
        }

        const tile = document.createElement('canvas');
        tile.width = tileSize;
        tile.height = tileSize;
        tile.dataset.tileMode = 'detail';
        tile.dataset.tileLoaded = 'false';
        tile.dataset.sourceTileCount = '4';

        const sourceZoom = coords.z + 1;
        const sourceTilesPerSide = 2;
        const sourceTileSize = tileSize / sourceTilesPerSide;
        const context = tile.getContext('2d');
        let remaining = sourceTilesPerSide ** 2;
        let firstError = null;
        const complete = error => {
            if (error) firstError = firstError || error;
            remaining--;
            if (remaining === 0) {
                if (firstError) console.error('Detail-mode tile failed to load:', firstError);
                tile.dataset.tileLoaded = firstError ? 'error' : 'true';
                done(firstError, tile);
            }
        };

        for (let row = 0; row < sourceTilesPerSide; row++) {
            for (let column = 0; column < sourceTilesPerSide; column++) {
                const sourceX = coords.x * sourceTilesPerSide + column;
                const sourceY = coords.y * sourceTilesPerSide + row;
                const image = new Image();
                image.crossOrigin = 'anonymous';
                image.onload = () => {
                    context.drawImage(image, column * sourceTileSize, row * sourceTileSize, sourceTileSize, sourceTileSize);
                    complete();
                };
                image.onerror = () => complete(new Error(image.src));
                image.src = url
                    .replace('{z}', sourceZoom)
                    .replace('{x}', sourceX)
                    .replace('{y}', sourceY);
            }
        }

        return tile;
    };

    return layer;
}

function createBevLayer() {
    return createDetailModeTileLayer(
        'https://maps.bev.gv.at/tiles/karte/{z}/{x}/{y}.png',
        {
            tileSize: 256,
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.bev.gv.at/" target="_blank">BEV</a>'
        },
        zoom => zoom < 16
    );
}

let map, overviewLayer, detailLayer, hikingLayer, cyclingLayer, currentBaseLayer, viewBeforeBev;
let photoMarkers = [], currentMarkers = [], allMarkers = [], loadedTracks = {};
const trackElevationReferenceCache = new Map();
let peakRecords = [], peakMarkers = [], peaksLoaded = false, peakLoadFailed = false, peakLoadPromise = null, showPeaksOnMap = false, filterPeaksByFilters = false;
let peakFindMatches = [], peakFindPosition = -1;
let coordinatePickMode = false, coordinateSelectionMarker = null, lastCopiedCoordinates = '';
let trackCreateMode = false, trackCreatePoints = [], trackCreateMarkers = [], trackCreatePolyline = null;
let trackCreateElevationTimer = null, trackCreateElevationRequest = 0, trackCreateElevationState = 'idle';
let existingTrackEditMode = false, existingTrackXml = null, existingTrackFilename = '', existingTrackPoints = [], existingTrackMarkers = [], existingTrackPolyline = null, existingTrackArrowDecorator = null, existingTrackSource = null, existingTrackSourceStyles = [], existingTrackSourceDecorators = [];
let selectedExistingTrackPoint = -1, selectedExistingTrackMarker = null;
let trackEditorMode = 'new', trackPointPickerAction = null;
let trackPointDragActive = false;
const ACTIVITY_FILTER_KEYS = ['ski', 'piste', 'hike', 'scramble', 'climb', 'alpine', 'bike', 'bike+hike', 'trip'];
let activeFilters = { ski: true, piste: true, hike: true, scramble: true, climb: true, alpine: true, bike: true, 'bike+hike': true, trip: true, unknown: true };
let activeTxtSearch = '';
let activeSearchMode = 'literal';
let selectedTourIdx = null;
let activeYear = 'All', isInitialLoad = true; 
let typingTimer;               // Timer for real-time debounce (hesitate with immediate search)
const doneTypingInterval = 1200; // Wait ###ms after typing stops

// Calculate this ONCE when the page loads
/* -------------------------------------------------------------------------
 * which repo holds the assets for a given year?
 * befor y2k: 19XXs repo, after y2k: calculate decade and return e.g. "2020s"
 * Beyond that path the year-folder holds all gpx/img files.
 * -----------------------------------------------------------------------*/
function getAssetBase(year) {
    const base = isLocal? "./data/" : ASSETBASE_URL;
        
    return `${base}${year}/`;
}

function inheritTripAlbumLinks(records) {
    const albumByTripId = new Map();
    records.forEach(record => {
        const tripId = record.tripid?.trim();
        if (tripId && record.album?.startsWith('http') && !albumByTripId.has(tripId)) {
            albumByTripId.set(tripId, record.album);
        }
    });

    records.forEach(record => {
        const tripId = record.tripid?.trim();
        if (tripId && !record.album?.startsWith('http') && albumByTripId.has(tripId)) {
            record.album = albumByTripId.get(tripId);
        }
    });
}

/* -------------------------------------------------------------------------
 * TOGGLE Sidebar (Hamburger Menu) 
 * parameter: 'toggle', 'open', 'close'
 * -----------------------------------------------------------------------*/
function toggleSidebar(action = 'toggle') {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebar-overlay');
    
    // 1. Soll explizit geöffnet werden?
    if (action === 'open') {
        sidebar.classList.add('open');
        overlay.classList.remove('hidden');
    } 
    // 2. Soll explizit geschlossen werden?
    else if (action === 'close') {
        sidebar.classList.remove('open');
        overlay.classList.add('hidden');
    } 
    // 3. Wenn kein Parameter übergeben wurde (action = 'toggle'): Zustand einfach umkehren
    else {
        sidebar.classList.toggle('open');
        if (sidebar.classList.contains('open')) {
            overlay.classList.remove('hidden');
        } else {
            overlay.classList.add('hidden');
        }
    }
}

/* -------------------------------------------------------------------------
 * TOGGLE (i)-Button (reading info.md)
 * -----------------------------------------------------------------------*/
// Variable, um zu speichern, ob wir die Info schon einmal geladen haben (Performance-Schutz)
let isInfoLoaded = false;

function toggleInfoModal() {
    const modal = document.getElementById('info-modal');
    const isOpening = modal.classList.contains('hidden');

    // Wenn das Modal geöffnet wird UND wir die Info noch nicht geladen haben
    if (isOpening && !isInfoLoaded) {
        fetch('info.md')
            .then(response => {
                if (!response.ok) throw new Error('info.md konnte nicht geladen werden');
                return response.text();
            })
            .then(markdownText => {
                // Konvertiert das info.md in HTML und injiziert es
                document.getElementById('info-modal-content').innerHTML = marked.parse(markdownText);
                isInfoLoaded = true; // Markieren, dass es geladen ist
            })
            .catch(err => {
                console.error(err);
                document.getElementById('info-modal-content').innerHTML = `<p class="text-red-500">Fehler beim Laden der Site-Info.</p>`;
            });
    }

    // Modal umschalten (anzeigen / verstecken)
    modal.classList.toggle('hidden');
}

/* -------------------------------------------------------------------------
 * TOGGLE Searchbar (sliding in from beneath top-nav)
 * -----------------------------------------------------------------------*/
function toggleTxtSearch() {
    const toolbar = document.getElementById('txtSearchToolbar');
    toolbar.classList.toggle('hidden'); // toggle on/off

    // if the search box is visible
    if (!toolbar.classList.contains('hidden')) {
        // put the focus into the textbox (no need to click it)
        document.getElementById('txtSearchInput').focus();
    } else {
        // Clear search when closing
        document.getElementById('txtSearchInput').value = '';
        handleTxtSearch(''); 
    }
}

/* -------------------------------------------------------------------------
 * TOGGLE PANEL opens gear/map button.
 * -----------------------------------------------------------------------*/
function togglePanel(panelId) {
    const target = document.getElementById(panelId);
    const isCurrentlyVisible = target.style.display === 'flex';
    document.querySelectorAll('.pop-out-panel').forEach(p => p.style.display = 'none');
    if (!isCurrentlyVisible) target.style.display = 'flex';
}

/* -------------------------------------------------------------------------
 * LOAD CONFIG load config.ts parameters:
 *   - MAPTILER_KEY
 *   - GOOGLE_SHEETS_URL holding the activities basic data
 *   - GOOGLE-SHEETS_PEAK_URL holding the peak data (2nd Tab)
 * ------------------------------------------------------------------------*/
// async function loadConfig() {
//     const response = await fetch(`./config.js?t=${new Date().getTime()}`);
//     if (!response.ok) throw new Error("Could not find config.js");
//     const text = await response.text();
//     const keyMatch = text.match(/MAPTILER_KEY\s*=\s*['"]([^'"]+)['"]/);
//     const tracestrackKeyMatch = isLocal? '' : text.match(/TRACESTRACK_KEY\s*=\s*['"]([^'"]+)['"]/);
//     const urlMatch = text.match(/SHEETS_CSV_URL\s*=\s*['"]([^'"]+)['"]/);
//     const peakUrlMatch = text.match(/SHEETS_CSV_PEAK_URL\s*=\s*['"]([^'"]+)['"]/);
//     const assetBaseMatch = text.match(/ASSETBASE_URL\s*=\s*['"]([^'"]+)['"]/);
//     if (keyMatch && tracestrackKeyMatch && urlMatch && assetBaseMatch) {
//         MAPTILER_KEY = keyMatch[1];
//         TRACESTRACK_KEY = tracestrackKeyMatch[1];
//         SHEETS_CSV_URL = urlMatch[1];
//         SHEETS_CSV_PEAK_URL = peakUrlMatch ? peakUrlMatch[1] : '';
//         ASSETBASE_URL = assetBaseMatch[1];
//     }
// }

/* -------------------------------------------------------------------------
 * FETCH SHEET DATA: The core logic to get data from Google-Sheets
 * ------------------------------------------------------------------------*/
async function fetchSheetData() {
    try {
        if (!SHEETS_CSV_URL) await loadConfig(); 
        const response = await fetch(`${SHEETS_CSV_URL}&t=${new Date().getTime()}`);
        const csvText = await response.text();
        const lines = csvText.split(/\r?\n/);
        const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
        const yearHeader = headers.find(header => /^(19|20)\d{2}$/.test(header));
        if (yearHeader && !headers.includes('year')) {
            headers[headers.indexOf(yearHeader)] = 'year';
        }

        photoMarkers = lines.slice(1).filter(l => l.trim() !== "").map(line => {
            const values = line.split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/);
            const obj = {};
            headers.forEach((h, i) => {
                let val = values[i] ? values[i].replace(/^"|"$/g, '').trim() : "";
                if (h === 'lat' || h === 'lon') val = parseFloat(val);
                obj[h] = val;
            });
            return obj;
        });

        // create collection info
        let lastTripId = null;

        photoMarkers = photoMarkers.map(p => {
            // Falls eine tripid vorhanden ist
            if (p.tripid && p.tripid !== "") {
                if (p.tripid !== lastTripId) {
                    // Dies ist der erste Record mit dieser ID -> Header markieren
                    p.isCollectionHeader = true;
                    lastTripId = p.tripid;
                } else {
                    // Folge-Record der gleichen ID -> Member
                    p.isCollectionHeader = false;
                }
            } else {
                // Keine tripid -> Einzelbild, kein Header
                p.isCollectionHeader = false;
                lastTripId = null; // Reset für den nächsten Block
            }
            
            // Clean up "undefined" strings in the data immediately after loading
            for (let key in p) {
                if (p[key] === "undefined" || p[key] === undefined) p[key] = "";
            }
            return p;
        });

        inheritTripAlbumLinks(photoMarkers);
        
        // FIXED: Initial Year Detection
        const yearsInData = [...new Set(photoMarkers.map(p => String(p.year || '')))]
                            .filter(y => y && y.length === 4)
                            .sort((a, b) => b - a);
        
        if (isInitialLoad) {
            const urlParams = new URLSearchParams(window.location.search);
            const hasDeepLink = urlParams.has('s') || urlParams.has('re') || urlParams.has('title'); // Prüft beide Varianten

            if (hasDeepLink) {
                // Wenn wir einen Deep-Link haben, zeigen wir ALLES an, 
                // damit die Suche den Marker sicher findet
                activeYear = 'All'; 
            } else {
                // Normaler Start: Das neueste Jahr nehmen
                activeYear = yearsInData.length > 0 ? yearsInData[0] : 'All';
            }
        }

        if (!map) {
            initMap();
            populateYearSidebar();
            switchView('portal'); // Always start in Portal
        } else {
            populateYearSidebar();
            renderPortal();
            renderMarkers();
        }
        
        return true; 
    } catch (e) {
        console.error("Fetch Error:", e);
        return false; 
    }
}

/* -------------------------------------------------------------------------
 * INIT MAP define layers, place the appropriate map
 * ------------------------------------------------------------------------*/
function initMap() {
    const startPos = [48.18, 14.17]; 
    map = L.map('map', { center: startPos, zoom: 11, zoomControl: false });
    
    // Define all available base layers
    baseLayers = {
        'opentopo': L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { 
             maxZoom: 18, 
             attribution: '&copy; OpenTopoMap' 
        }),
        // Top-O-Map HD (gestochen scharfe 512x512 Retina-Kacheln, tägliche OSM-Updates) aber mit lästigem watermark
        // 'opentopo': L.tileLayer('https://tile.top-o-map.com/{z}/{x}/{y}@2x.png', {
        //     tileSize: 512,
        //     zoomOffset: -1,
        //     maxZoom: 18,
        //     attribution: '&copy; <a href="https://top-o-map.com/" target="_blank">Top-O-Map</a> &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap contributors</a>'
        // }),

        // Optional: Top-O-Map HD Big (größere Schrift & Symbole für leichteres Ablesen)
        'opentopo_big': L.tileLayer('https://tile.top-o-map.com/tom2x/{z}/{x}/{y}.png', {
            maxZoom: 18,
            attribution: '&copy; <a href="https://top-o-map.com/" target="_blank">Top-O-Map</a> &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap contributors</a>'
        }),
        'tracestrack': L.tileLayer(`https://tile.tracestrack.com/topo__/{z}/{x}/{y}.webp?key=${TRACESTRACK_KEY}`, { // topo__/{z}/{x}/{y}@2x
            //tileSize: 512, zoomOffset: -1, 
            maxZoom: 19, 
            attribution: 'Map data © <a href="https://openstreetmap.org">OpenStreetMap</a> contributors, Map render © <a href="https://www.tracestrack.com/">Tracestrack</a>' 
        }),
        'maptiler': L.tileLayer(`https://api.maptiler.com/maps/outdoor-v4/{z}/{x}/{y}.png?key=${MAPTILER_KEY}`, { // anstelle outdoor-v4/{z}/{x}/{y}@2x
            tileSize: 512, zoomOffset: -1, 
            maxZoom: 19, 
            attribution: '<a href="https://www.maptiler.com/copyright/" target="_blank">&copy; MapTiler</a> <a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>' 
        }),
        'maptiler_winter': L.tileLayer(`https://api.maptiler.com/maps/winter-v4/{z}/{x}/{y}@2x.png?key=${MAPTILER_KEY}`, { // anstelle outdoor-v4/{z}/{x}/{y}@2x
            tileSize: 512, zoomOffset: -1, 
            maxZoom: 19, 
            attribution: '<a href="https://www.maptiler.com/copyright/" target="_blank">&copy; MapTiler</a> <a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>' 
        }),
        'osm': L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { 
            maxZoom: 19, 
            attribution: '&copy; OpenStreetMap' 
        }),
        'basemap': L.tileLayer('https://mapsneu.wien.gv.at/basemap/geolandbasemap/normal/google3857/{z}/{y}/{x}.png', {
            maxZoom: 20,
            attribution: '<a href="https://basemap.at/" target="_blank">&copy; basemap.at</a> (Standard)'
        }),
        'basemap_grau': L.tileLayer('https://mapsneu.wien.gv.at/basemap/bmapgrau/normal/google3857/{z}/{y}/{x}.png', {
            maxZoom: 20,
            attribution: '<a href="https://basemap.at/" target="_blank">&copy; basemap.at</a> (Grau)'
        }),
        'bev': createBevLayer(),
        'swisstopo': createDetailModeTileLayer(
            'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg',
            {
                maxZoom: 18,
                attribution: '&copy; <a href="https://www.swisstopo.admin.ch/" target="_blank">swisstopo</a>'
            },
            zoom => zoom < 17
        ),
        'sat_esri': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { 
            maxZoom: 19, 
            attribution: '&copy; Esri'
        }),
        'sat_maptiler': L.tileLayer(`https://api.maptiler.com/maps/hybrid-v4/{z}/{x}/{y}.jpg?key=${MAPTILER_KEY}`, {
            tileSize: 512,
            zoomOffset: -1,
            maxZoom: 19,
            attribution: '<a href="https://www.maptiler.com/copyright/" target="_blank">&copy; MapTiler</a> <a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>'
        }),
        'sat_google': L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
            maxZoom: 20,
            attribution: '&copy; Google'
        })
    };

    // Define Overlays (Waymarked Trails)
    overlays = {
        'hike': L.tileLayer('https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png'),
        'bike': L.tileLayer('https://tile.waymarkedtrails.org/mtb/{z}/{x}/{y}.png')
    };

    // Set the initial base layer
    changeBaseLayer('opentopo');

    // Simple zoom display update
    map.on('zoomend', () => {
        document.getElementById('zoom-level-display').innerText = map.getZoom();
        updateDetailModeStatus();
    });
    ['bev', 'swisstopo'].forEach(key => {
        baseLayers[key].on('loading load tileload tileerror tileunload', updateDetailModeStatus);
    });

    setupEvents();
    setupCoordinatePicker();
    if (!isLocal) {
        document.getElementById('open-track-editor-btn')?.remove();
        document.getElementById('track-editor-dock')?.remove();
    } else {
        updateExistingTrackSelect();
    }
    renderMarkers();
}

/* -------------------------------------------------------------------------
 * Change the shown map as of the selected button.
 * ------------------------------------------------------------------------*/
function changeBaseLayer(layerKey) {
    const enteringBev = layerKey === 'bev' && currentBaseLayer !== 'bev';
    const leavingBev = currentBaseLayer === 'bev' && layerKey !== 'bev';
    if (enteringBev) {
        viewBeforeBev = {
            center: map.getCenter(),
            zoom: map.getZoom(),
            maxZoom: map.getMaxZoom()
        };
    }

    // 1. Remove the current active base layer from the map
    Object.keys(baseLayers).forEach(key => {
        if (map.hasLayer(baseLayers[key])) {
            map.removeLayer(baseLayers[key]);
        }
    });

    // 2. Add the selected layer
    currentBaseLayer = layerKey;
    detailModeEnabled = detailModeByLayer[layerKey] === true;
    baseLayers[layerKey].addTo(map);
    updateDetailModeControl();
    updateDetailModeStatus();
    if (enteringBev) {
        map.setMaxZoom(16);
        if (map.getZoom() > 16) map.setZoom(16, { animate: false });
    } else if (leavingBev && viewBeforeBev !== undefined) {
        map.setMaxZoom(viewBeforeBev.maxZoom);
        map.setView(viewBeforeBev.center, viewBeforeBev.zoom, { animate: false });
        viewBeforeBev = undefined;
    }
    if (!leavingBev) {
        focusRegionalBaseLayerIfNeeded(layerKey);
    }

    // 3. Update the UI - Remove 'active' class from ALL, add to CLICKED
    document.querySelectorAll('.base-layer-btn').forEach(btn => {
        btn.classList.remove('filter-button-active');
        btn.classList.add('bg-white'); // Return to default
    });

    const activeBtn = document.getElementById('btn-' + layerKey);
    if (activeBtn) {
        activeBtn.classList.add('filter-button-active');
        activeBtn.classList.remove('bg-white');
    }
}

function setDetailMode(enabled) {
    detailModeEnabled = enabled;
    if (Object.hasOwn(detailModeByLayer, currentBaseLayer)) {
        detailModeByLayer[currentBaseLayer] = enabled;
    }
    updateDetailModeControl();
    if (['bev', 'swisstopo'].includes(currentBaseLayer)) {
        baseLayers[currentBaseLayer].redraw();
    }
    updateDetailModeStatus();
}

function updateDetailModeControl() {
    const control = document.getElementById('map-detail-mode');
    if (!control) return;

    const supported = ['bev', 'swisstopo'].includes(currentBaseLayer);
    control.disabled = !supported;
    control.checked = detailModeEnabled;
    control.title = currentBaseLayer === 'bev'
        ? 'Verwendet jeweils Kacheln der nächsthöheren Zoomstufe, sofern BEV sie bereitstellt.'
        : currentBaseLayer === 'swisstopo'
            ? 'Verwendet eine Zoomstufe feinere Kacheln bis Kartenzoom 16.'
            : 'Für diese Kartenquelle ist der Detailmodus derzeit nicht verfügbar.';
}

function updateDetailModeStatus() {
    const status = document.getElementById('map-detail-mode-status');
    if (!status) return;

    const layer = baseLayers?.[currentBaseLayer];
    if (!layer?.supportsDetailAtZoom) {
        status.textContent = 'Für diese Karte nicht verfügbar';
        return;
    }

    const tiles = Array.from(layer.getContainer()?.querySelectorAll('[data-tile-mode]') || []);
    const counts = {
        detailVisible: 0,
        detailSources: 0,
        standardVisible: 0,
        standardSources: 0,
        pending: 0,
        failed: 0
    };
    tiles.forEach(tile => {
        if (tile.dataset.tileLoaded === 'true') {
            const mode = tile.dataset.tileMode;
            counts[`${mode}Visible`]++;
            counts[`${mode}Sources`] += Number(tile.dataset.sourceTileCount);
        } else if (tile.dataset.tileLoaded === 'false') {
            counts.pending++;
        } else if (tile.dataset.tileLoaded === 'error') {
            counts.failed++;
        }
    });

    const loadedModes = [];
    if (counts.detailVisible) {
        loadedModes.push(`Detail: ${counts.detailVisible} sichtbar / ${counts.detailSources} Quellkacheln`);
    }
    if (counts.standardVisible) {
        loadedModes.push(`Standard: ${counts.standardVisible} sichtbar / ${counts.standardSources} Quellkacheln`);
    }
    if (counts.pending) loadedModes.push(`Lädt: ${counts.pending}`);
    if (counts.failed) loadedModes.push(`Fehler: ${counts.failed}`);

    if (!loadedModes.length) {
        status.textContent = detailModeEnabled && layer.supportsDetailAtZoom(map.getZoom())
            ? 'Warte auf Detailkacheln'
            : 'Warte auf Standardkacheln';
        return;
    }

    status.textContent = `Geladene Kacheln — ${loadedModes.join(', ')}`;
}

function focusRegionalBaseLayerIfNeeded(layerKey) {
    const coverage = {
        swisstopo: {
            bounds: L.latLngBounds([45.7, 5.8], [47.9, 10.7]),
            center: [46.8, 8.2]
        },
        basemap: {
            bounds: L.latLngBounds([46.3, 9.4], [49.1, 17.2]),
            center: [47.6, 14.1]
        },
        basemap_grau: {
            bounds: L.latLngBounds([46.3, 9.4], [49.1, 17.2]),
            center: [47.6, 14.1]
        },
        bev: {
            bounds: L.latLngBounds([46.3, 9.4], [49.1, 17.2]),
            center: [47.6, 14.1]
        }
    }[layerKey];
    if (!coverage || map.getBounds().intersects(coverage.bounds)) return;
    map.setView(coverage.center, 7);
}

/* -------------------------------------------------------------------------
 * Determine the actual view: portal (Grid) or map (Leaflet)
 * If nothing is already rendered (within initial fetchSheetData)
 * we return the default: portal otherwise it depends on the viaibility
 * attribute of the portal-view
 * ------------------------------------------------------------------------*/
function getCurrentView() {
    const portal = document.getElementById('portal-view');
    const peaks = document.getElementById('peaks-view');
    if (peaks && peaks.style.display !== 'none') return 'peaks';
    
    // Check the actual computed style or the inline style
    if (portal && portal.style.display === 'none') {
        return 'map';
    }
    return 'portal'; // the default for the initial view
}

/* -------------------------------------------------------------------------
 * Determine index of the topmost fully visible potal card.
 * If a card has its top beyond the header (at 60px) it is fully visible.
 * ------------------------------------------------------------------------*/
function getTopPortalIndex() {
    const portal = document.getElementById('portal-view');
    if (!portal) return null;

    const cards = document.querySelectorAll('.portal-card');
    const portalRect = portal.getBoundingClientRect();
    const visibleCards = [...cards].filter(card => {
        const rect = card.getBoundingClientRect();
        return rect.bottom > portalRect.top && rect.top < portalRect.bottom;
    });

    if (visibleCards.length === 0) return null;

    visibleCards.sort((first, second) =>
        first.getBoundingClientRect().top - second.getBoundingClientRect().top
    );
    return parseInt(visibleCards[0].dataset.idx, 10);
}

/* -------------------------------------------------------------------------
 * Switches between Portal (Grid) and Map (Leaflet)
 * @param {string} view - 'portal' or 'map'
 * @param {boolean} shouldFlyToTopIdx - whether to fly to the top visible index
 * ------------------------------------------------------------------------*/
function switchView(view, shouldFlyToTopIdx = false) {
    const openLightbox = document.getElementById('photo-lightbox');
    if (openLightbox && !openLightbox.classList.contains('hidden')) {
        closePhotoLightbox();
    }
    const isMap = view === 'map';
    const isPeaks = view === 'peaks';
    if (isPeaks) {
        if (!peaksLoaded && activeYear !== 'All') {
            activeYear = 'All';
            populateYearSidebar();
        }
        loadPeakData();
    }
    // retrieve the index of the topmost visible card in the portal before switching
    console.log(`Switching to ${view} view. shouldFlyToTopIdx: ${shouldFlyToTopIdx}`);  
    let topIdx = null;
    if (isMap && shouldFlyToTopIdx) {
        topIdx = selectedTourIdx ?? getTopPortalIndex();
        if (selectedTourIdx === null) selectedTourIdx = topIdx;
    }
    
    // We toggle the display of the two main containers
    document.getElementById('portal-view').style.display = isMap || isPeaks ? 'none' : 'block';
    document.getElementById('peaks-view').style.display = isPeaks ? 'block' : 'none';
    document.getElementById('map-view').style.display = isMap ? 'block' : 'none';
    
    // Portal Button State
    const portalBtn = document.getElementById('nav-portal');
    portalBtn.classList.toggle('opacity-50', isMap);
    portalBtn.classList.toggle('bg-transparent', isMap);
    portalBtn.classList.toggle('bg-white', !isMap);
    portalBtn.classList.toggle('shadow-sm', !isMap);

    // Map Button State
    const mapBtn = document.getElementById('nav-map');
    mapBtn.classList.toggle('opacity-50', !isMap);
    mapBtn.classList.toggle('bg-transparent', !isMap);
    mapBtn.classList.toggle('bg-white', isMap);
    mapBtn.classList.toggle('shadow-sm', isMap);

    const peaksBtn = document.getElementById('nav-peaks');
    peaksBtn.classList.toggle('opacity-50', !isPeaks);
    peaksBtn.classList.toggle('bg-transparent', !isPeaks);
    peaksBtn.classList.toggle('bg-white', isPeaks);
    peaksBtn.classList.toggle('shadow-sm', isPeaks);

    // seems obsolete, but ensures inital setting on refresh (if year not changed)
    const label = document.getElementById('current-year-label');
    label.innerText = `${myTitle}: ${activeYear}` + '\u200A'; // add a hairspace to prevent cut of last character

    if(isMap && map) {
        setTimeout(() => {
            map.invalidateSize();
            renderMarkers(); // Force markers to re-evaluate their 'active' status
            if ( shouldFlyToTopIdx && topIdx !== null ) {
                console.log("switchView::Top Portal Index:", topIdx, "title:", photoMarkers[topIdx] ? photoMarkers[topIdx].title : "N/A");
                if (topIdx !== null && photoMarkers[topIdx] && hasTourCoordinates(photoMarkers[topIdx]))
                    { map.flyTo([photoMarkers[topIdx].lat, photoMarkers[topIdx].lon], 11, { duration: 1.5 }); }
                else
                    { window.syncToFirstVisible(); }
            }
        }, 300); // Give CSS time to render the div
    } else {
        if (isPeaks) renderPeaksGrid();
        else renderPortal();
        if (selectedTourIdx !== null) {
            restorePortalCard(selectedTourIdx);
        }
    }
}

function parseCsv(text) {
    const rows = [];
    let row = [], value = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '"' && quoted && text[i + 1] === '"') {
            value += '"';
            i++;
        } else if (char === '"') {
            quoted = !quoted;
        } else if (char === ',' && !quoted) {
            row.push(value); value = '';
        } else if ((char === '\n' || char === '\r') && !quoted) {
            if (char === '\r' && text[i + 1] === '\n') i++;
            row.push(value); value = '';
            if (row.some(cell => cell.trim())) rows.push(row);
            row = [];
        } else {
            value += char;
        }
    }
    if (value.length || row.length) {
        row.push(value);
        if (row.some(cell => cell.trim())) rows.push(row);
    }
    return rows;
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

function peakField(record, ...names) {
    for (const name of names) {
        const value = record[name];
        if (value !== undefined && value !== '') return value;
    }
    return '';
}

async function loadPeakData(forceRefresh = false) {
    if (peaksLoaded && !forceRefresh) return peakRecords;
    if (peakLoadPromise) return peakLoadPromise;
    peakLoadPromise = (async () => {
        try {
            // if (!SHEETS_CSV_PEAK_URL) await loadConfig();
            if (!SHEETS_CSV_PEAK_URL) throw new Error('Peaks CSV URL is not configured');
            const separator = SHEETS_CSV_PEAK_URL.includes('?') ? '&' : '?';
            const response = await fetch(`${SHEETS_CSV_PEAK_URL}${separator}t=${Date.now()}`);
            if (!response.ok) throw new Error(`Peaks CSV request failed (${response.status})`);
            const csvText = await response.text();
            if (/accounts\.google\.com|<html/i.test(csvText.slice(0, 500))) {
                throw new Error('Peaks sheet is not publicly published as CSV');
            }
            const rows = parseCsv(csvText);
            if (!rows.length) throw new Error('Peaks CSV is empty or has no header row');
            const headers = (rows.shift() || []).map(header => header.trim().toLowerCase().replace(/[\s-]+/g, '_'));
            const refreshedPeakRecords = rows.map((cells, rowIndex) => {
                const record = {};
                headers.forEach((header, index) => record[header] = (cells[index] || '').trim());
                record.sheet_row = rowIndex + 2;
                record.name = peakField(record, 'name', 'peak', 'peak_name', 'title', 'gipfel');
                record.massif = peakField(record, 'massif', 'massiv', 'range', 'gebirge', 'gebirgsgruppe');
                record.elevation = Number(String(peakField(record, 'elevation', 'height', 'elev', 'm', 'hoehe', 'höhe')).replace(',', '.')) || 0;
                record.first_visit = peakField(record, 'first_visit', 'date', 'firstvisit', 'erstbesteigung', 'first_visit_date', 'date_of_first_visit', 'datum1', 'datum_erstbesuch');
                record.additional_visit = peakField(record, 'additional_visit', 'visit2', 'second_visit', 'datum2');
                record.hint = peakField(record, 'hint', 'hinweis');
                const latitude = peakField(record, 'lat', 'latitude');
                const longitude = peakField(record, 'lon', 'lng', 'longitude');
                record.latRaw = latitude;
                record.lonRaw = longitude;
                record.lat = latitude === '' ? NaN : Number(String(latitude).replace(',', '.'));
                record.lon = longitude === '' ? NaN : Number(String(longitude).replace(',', '.'));
                record.remark = peakField(record, 'remark', 'remarks', 'comment', 'notes', 'bemerkung');
                return record;
            });
            if (!refreshedPeakRecords.length) throw new Error('Peaks CSV has no rows with a recognized name column');
            const isFirstPeakLoad = !peaksLoaded;
            peakMarkers.forEach(marker => {
                if (map && map.hasLayer(marker)) map.removeLayer(marker);
            });
            peakRecords = refreshedPeakRecords;
            peakMarkers = [];
            peaksLoaded = true;
            peakLoadFailed = false;
            if (isFirstPeakLoad) showPeaksOnMap = true;
            const peaksMapToggle = document.getElementById('show-peaks-map');
            if (peaksMapToggle) peaksMapToggle.checked = showPeaksOnMap;
            populateYearSidebar();
            renderPeaksGrid();
            renderPeakMarkers();
            return peakRecords;
        } catch (error) {
            console.error('Peaks load failed:', error);
            peakLoadFailed = true;
            renderPeaksGrid();
            return forceRefresh ? null : [];
        } finally {
            peakLoadPromise = null;
        }
    })();
    return peakLoadPromise;
}

function getPeakYear(record) {
    const match = String(record.first_visit || '').match(/\d{4}/);
    return match ? match[0] : '';
}

function isValidPeakCoordinate(value, minimum, maximum) {
    return Number.isFinite(value) && value >= minimum && value <= maximum;
}

function hasValidPeakCoordinates(peak) {
    return isValidPeakCoordinate(peak.lat, -90, 90)
        && isValidPeakCoordinate(peak.lon, -180, 180);
}

function parsePeakDate(value) {
    const text = String(value || '').trim();
    let match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
    match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
    if (match) return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1])).getTime();
    const timestamp = Date.parse(text);
    return Number.isNaN(timestamp) ? NaN : timestamp;
}

function formatPeakDate(value) {
    const timestamp = parsePeakDate(value);
    if (Number.isNaN(timestamp)) return value || '';
    const date = new Date(timestamp);
    return `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}.${date.getFullYear()}`;
}

window.togglePeakSortDirection = function() {
    const button = document.getElementById('peak-sort-direction');
    const descending = button.dataset.direction !== 'desc';
    button.dataset.direction = descending ? 'desc' : 'asc';
    button.textContent = descending ? 'Z→A' : 'A→Z';
    renderPeaksGrid();
};

function getFilteredPeaks() {
    return peakRecords.filter(record => {
        const year = getPeakYear(record);
        if (!filterPeaksByFilters) return true;
        const yearMatches = activeYear === 'All' || year === activeYear;
        return yearMatches && matchesTxtSearch({
            title: record.name,
            tags: record.massif,
            description: [record.first_visit, record.additional_visit, record.hint, record.remark].filter(Boolean).join(' ')
        }, activeTxtSearch);
    });
}

function getPeakFindText(peak) {
    return [peak.name, peak.m, peak.elevation, peak.massif, peak.first_visit, peak.additional_visit,
        peak.hint, peak.latRaw, peak.lonRaw, hasValidPeakCoordinates(peak) ? '' : 'ungültig koordinaten fehler invalid']
        .filter(Boolean).join(' ').toLocaleLowerCase();
}

function updatePeakFindMatches(moveToFirst = false) {
    const query = document.getElementById('peak-find-input')?.value.trim().toLocaleLowerCase() || '';
    const visiblePeaks = getFilteredPeaks();
    peakFindMatches = query ? visiblePeaks
        .filter(peak => getPeakFindText(peak).includes(query))
        .map(peak => peakRecords.indexOf(peak)) : [];
    if (peakFindMatches.length === 0) peakFindPosition = -1;
    else if (moveToFirst || peakFindPosition < 0 || peakFindPosition >= peakFindMatches.length) peakFindPosition = 0;
    updatePeakFindDisplay(moveToFirst);
}

function updatePeakFindDisplay(scrollToCurrent = false) {
    const count = document.getElementById('peak-find-count');
    const currentPeakIndex = peakFindMatches[peakFindPosition];
    if (count) count.textContent = peakFindMatches.length
        ? `${peakFindPosition + 1}/${peakFindMatches.length}`
        : '0/0';
    document.querySelectorAll('#peaks-grid tr[data-peak-index]').forEach(row => {
        const rowIndex = Number(row.dataset.peakIndex);
        row.classList.toggle('peak-find-match', peakFindMatches.includes(rowIndex));
        row.classList.toggle('peak-find-current', rowIndex === currentPeakIndex);
    });
    if (scrollToCurrent && currentPeakIndex !== undefined) {
        const row = document.querySelector(`#peaks-grid tr[data-peak-index="${currentPeakIndex}"]`);
        const view = document.getElementById('peaks-view');
        const toolbar = document.querySelector('.peaks-toolbar');
        if (row && view && toolbar) {
            const rowRect = row.getBoundingClientRect();
            const viewRect = view.getBoundingClientRect();
            const toolbarRect = toolbar.getBoundingClientRect();
            const visibleTop = Math.max(viewRect.top, toolbarRect.bottom) + 8;
            const visibleBottom = viewRect.bottom - 8;
            if (rowRect.top < visibleTop || rowRect.bottom > visibleBottom) {
                view.scrollBy({ top: rowRect.top - visibleTop, behavior: 'smooth' });
            }
        }
    }
}

window.searchPeaks = function() {
    peakFindPosition = 0;
    updatePeakFindMatches(true);
};

window.navigatePeakFind = function(direction) {
    if (peakFindMatches.length === 0) return;
    peakFindPosition = (peakFindPosition + direction + peakFindMatches.length) % peakFindMatches.length;
    updatePeakFindDisplay(true);
};

window.handlePeakFindKey = function(event) {
    if (event.key === 'Enter') {
        event.preventDefault();
        navigatePeakFind(event.shiftKey ? -1 : 1);
    }
};

document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
        closePhotoLightbox();
        clearExistingTrackEdit();
        if (trackCreateMode) {
            trackCreateMode = false;
            map.getContainer().classList.remove('track-create-mode');
            updateTrackCreateControls();
        }
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && getCurrentView() === 'peaks') {
        event.preventDefault();
        const input = document.getElementById('peak-find-input');
        input?.focus();
        input?.select();
    }
});

function positionPhotoLightboxClose() {
    const lightbox = document.getElementById('photo-lightbox');
    const enlargedImage = document.getElementById('photo-lightbox-image');
    if (!lightbox || !enlargedImage || !lightbox.classList.contains('photo-lightbox-on-map')) return;

    const box = lightbox.getBoundingClientRect();
    const image = enlargedImage.getBoundingClientRect();
    if (!image.width || !image.height) return;

    const size = 44;
    const inset = 8;
    const left = image.right - box.left - size - inset;
    const top = image.top - box.top + inset;

    lightbox.style.setProperty('--photo-close-left', `${Math.max(0, left)}px`);
    lightbox.style.setProperty('--photo-close-top', `${Math.max(0, top)}px`);
}

window.openPhotoLightbox = function(image) {
    const lightbox = document.getElementById('photo-lightbox');
    const enlargedImage = document.getElementById('photo-lightbox-image');
    if (!lightbox || !enlargedImage || !image?.src) return;

    enlargedImage.src = image.src;
    enlargedImage.alt = image.alt || '';
    lightbox.classList.remove('photo-lightbox-on-map');
    if (getCurrentView() === 'map') {
        const mapContainer = document.getElementById('map-container');
        if (mapContainer) {
            const bounds = mapContainer.getBoundingClientRect();
            lightbox.style.left = `${bounds.left}px`;
            lightbox.style.top = `${bounds.top}px`;
            lightbox.style.width = `${bounds.width}px`;
            lightbox.style.height = `${bounds.height}px`;
            lightbox.classList.add('photo-lightbox-on-map');
        }
    } else {
        lightbox.style.removeProperty('left');
        lightbox.style.removeProperty('top');
        lightbox.style.removeProperty('width');
        lightbox.style.removeProperty('height');
    }
    lightbox.classList.remove('hidden');
    requestAnimationFrame(() => positionPhotoLightboxClose());
};

window.closePhotoLightbox = function() {
    const lightbox = document.getElementById('photo-lightbox');
    const enlargedImage = document.getElementById('photo-lightbox-image');
    if (!lightbox || !enlargedImage) return;

    lightbox.classList.add('hidden');
    lightbox.classList.remove('photo-lightbox-on-map');
    lightbox.style.removeProperty('left');
    lightbox.style.removeProperty('top');
    lightbox.style.removeProperty('width');
    lightbox.style.removeProperty('height');
    enlargedImage.removeAttribute('src');
    lightbox.style.removeProperty('--photo-close-left');
    lightbox.style.removeProperty('--photo-close-top');
};

window.handlePhotoLightboxBackdrop = function(event) {
    if (event.target === event.currentTarget) closePhotoLightbox();
};

document.getElementById('photo-lightbox-image')?.addEventListener('load', positionPhotoLightboxClose);
window.addEventListener('resize', positionPhotoLightboxClose);

function renderPeaksGrid() {
    const container = document.getElementById('peaks-grid');
    if (!container) return;
    if (!peaksLoaded) {
        container.innerHTML = peakLoadFailed
            ? '<p class="text-red-600">Could not load peaks. Check that the peaks tab is published as CSV and that its URL is correct.</p>'
            : '<p class="text-slate-500">Loading peaks…</p>';
        return;
    }
    const sortKey = document.getElementById('peak-sort')?.value || 'name';
    const descending = document.getElementById('peak-sort-direction')?.dataset.direction === 'desc';
    const records = getFilteredPeaks().sort((first, second) => {
        let comparison;
        if (sortKey === 'elevation') {
            comparison = first.elevation - second.elevation;
        } else if (sortKey === 'first_visit') {
            const firstDate = parsePeakDate(first.first_visit);
            const secondDate = parsePeakDate(second.first_visit);
            comparison = Number.isNaN(firstDate) ? (Number.isNaN(secondDate) ? 0 : 1)
                : Number.isNaN(secondDate) ? -1 : firstDate - secondDate;
        } else {
            comparison = String(first[sortKey] || '').localeCompare(String(second[sortKey] || ''), undefined, { sensitivity: 'base' });
        }
        if (!comparison) return first.sheet_row - second.sheet_row;
        return descending ? -comparison : comparison;
    });
    const count = document.getElementById('peaks-count');
    const invalidCoordinateCount = peakRecords.filter(peak => !hasValidPeakCoordinates(peak)).length;
    if (count) count.textContent = `${records.length} shown / ${peakRecords.length} loaded${invalidCoordinateCount ? ` · ${invalidCoordinateCount} Koordinatenfehler` : ''}`;
    container.innerHTML = `
        <div class="overflow-x-auto bg-white border border-slate-200">
            <table class="peaks-table">
                <thead><tr>
                    <th class="peak-row-number">Row</th><th>Gipfel</th><th class="peak-elevation">m</th><th>Gebirge</th><th>Datum1</th><th>Hinweis</th><th>Lat</th><th>Lon</th>
                </tr></thead>
                <tbody>${records.map((peak, index) => `
                        <tr data-peak-index="${peakRecords.indexOf(peak)}" class="${hasValidPeakCoordinates(peak) ? '' : 'peak-invalid-coordinates'}">
                        <td class="peak-row-number">${index + 1}</td>
                        <td>${peak.name ? `<button class="peak-name-button" onclick="focusPeak(${peakRecords.indexOf(peak)})">${escapeHtml(peak.name)}</button>` : '<span class="text-red-600">(blank)</span>'}</td>
                        <td class="peak-elevation">${escapeHtml(peak.m || peak.elevation || '')}</td>
                        <td>${escapeHtml(peak.massif)}</td>
                        <td class="peak-date">${escapeHtml(formatPeakDate(peak.first_visit))}</td>
                        <td>${escapeHtml(peak.hint)}</td>
                        <td class="${isValidPeakCoordinate(peak.lat, -90, 90) ? '' : 'peak-invalid-coordinate'}" title="${isValidPeakCoordinate(peak.lat, -90, 90) ? '' : 'Breitengrad muss zwischen -90 und 90 liegen'}">${escapeHtml(peak.latRaw)}${isValidPeakCoordinate(peak.lat, -90, 90) ? '' : ' ⚠'}</td>
                        <td class="${isValidPeakCoordinate(peak.lon, -180, 180) ? '' : 'peak-invalid-coordinate'}" title="${isValidPeakCoordinate(peak.lon, -180, 180) ? '' : 'Längengrad muss zwischen -180 und 180 liegen'}">${escapeHtml(peak.lonRaw)}${isValidPeakCoordinate(peak.lon, -180, 180) ? '' : ' ⚠'}</td>
                    </tr>
                `).join('')}</tbody>
            </table>
            ${records.length ? '' : '<p class="p-4 text-slate-500">No peaks match the current filters.</p>'}
        </div>`;
    updatePeakFindMatches();
}

window.togglePeakMap = async function(enabled) {
    showPeaksOnMap = enabled;
    if (enabled) await loadPeakData();
    renderPeakMarkers();
};

window.togglePeakFilters = function(enabled) {
    filterPeaksByFilters = enabled;
    renderPeaksGrid();
    renderPeakMarkers();
};

window.focusPeak = async function(index) {
    await loadPeakData();
    const peak = peakRecords[index];
    if (!peak || !hasValidPeakCoordinates(peak)) return;
    const year = getPeakYear(peak);
    if (filterPeaksByFilters && year && activeYear !== 'All' && activeYear !== year) window.updateActiveYear(year);
    showPeaksOnMap = true;
    const toggle = document.getElementById('show-peaks-map');
    if (toggle) toggle.checked = true;
    switchView('map');
    setTimeout(() => {
        renderPeakMarkers();
        map.flyTo([peak.lat, peak.lon], 12, { duration: 1.2 });
        const marker = peakMarkers[index];
        if (marker) marker.openPopup();
    }, 350);
};

function restorePortalCard(idx, attempt = 0) {
    const card = document.querySelector(`.portal-card[data-idx="${idx}"]`);
    if (card) {
        card.scrollIntoView({ block: 'start' });
        return;
    }

    if (attempt < 20) {
        requestAnimationFrame(() => restorePortalCard(idx, attempt + 1));
    }
}

/**
 * fire the Text-Search of the top-nav popup
 * But do not search immediately with each key-stroke
 * (check the typingTimer for the lag)
 */
function handleTxtSearch(val, isForced = false) {
    // 1. Clear any existing timer
    clearTimeout(typingTimer);

    // 2. If it's "Forced" (Enter key or Go button)
    if (isForced) {
        executeSearch(val,true); // close the keyboard, de-focus
        return;
    }

    // 3. Otherwise, set the "Live Search" timer
    typingTimer = setTimeout(() => {
        executeSearch(val,false); // do not hide the keyboard & de-focus
    }, doneTypingInterval);
}

/**
 * execute the Text-Search of the top-nav popup
 */
function executeSearch(val, shouldBlur) {
    activeTxtSearch = val;
    activeSearchMode = document.getElementById('regexSearchToggle')?.checked ? 'regex' : 'literal';
    updateTrackLoadControls();
    const urlParams = new URLSearchParams(window.location.search);
    const deepLinkKey = urlParams.has('re') ? 're' : 's';
    const deepLinkQuery = urlParams.get(deepLinkKey);
    if (deepLinkQuery !== null && (val !== deepLinkQuery || activeSearchMode !== (deepLinkKey === 're' ? 'regex' : 'literal'))) {
        urlParams.delete('s');
        urlParams.delete('re');
        urlParams.delete('view');
        const newUrl = `${window.location.pathname}${urlParams.toString() ? `?${urlParams}` : ''}${window.location.hash}`;
        window.history.replaceState({}, '', newUrl);
    }
        
    // Use the logic that matches your switchView method
    const isMapActive = document.getElementById('map-view').style.display === 'block';

    if (isMapActive) {
        renderMarkers();
    } else if (getCurrentView() === 'peaks') {
        renderPeaksGrid();
    } else {
        renderPortal();
    }

    
    // Only hide keyboard if user explicitly hit Enter/Go
    if (shouldBlur) {
        document.activeElement.blur();
    }
}

/**
 * Internal helper for general text search
 * Checks multiple fields and handles multiple words
 */
function matchesTxtSearch(p, searchStr) {
    if (!searchStr || searchStr.trim() === "") return true;

    const fields = [p.title, p.tags, p.description].map(value => value || "");
    if (activeSearchMode === 'regex') {
        try {
            const regex = new RegExp(searchStr, 'i');
            return fields.some(value => regex.test(value));
        } catch {
            return false;
        }
    }

    const searchText = searchStr.toLowerCase();
    return fields.some(value => value.toLowerCase().includes(searchText));
}

/**--------------------------------------------------------------
 * Updates the global year filter and refreshes all views
 * @param {string} yr - The selected year (e.g., '2024' or 'All')
 *-------------------------------------------------------------*/
window.updateActiveYear = function(yr) {
    activeYear = yr;
    updateTrackLoadControls();
    
    // Sync the Sidebar (Left)
    populateYearSidebar(); 
    
    // Update the Top Nav Label
    const isMapVisible = (document.getElementById('map-view').style.display === 'block');
    const label = document.getElementById('current-year-label');
    label.innerText = `${myTitle}: ${yr}`+ '\u200A'; // add a hairspace to prevent cut of last character
    
    // Refresh views
    if ( isMapVisible ) {
        renderMarkers();
    } else if (getCurrentView() === 'peaks') {
        renderPeaksGrid();
    } else {
        renderPortal(); 
    }
    
    // toggle Hamburger when window screen is small
    if (window.innerWidth <= 768) toggleSidebar();
};

/**-------------------------------------------------------------
 * Within the map view toggle the track button
 * @param url (track)
 * @param activityId (id of marker)
 *------------------------------------------------------------*/
window.toggleTrack = function(url, activityId) {
    if (window.currentTrackUrl === url) {
        // Already showing this one? Remove it.
        removeTrack(); 
    } else {
        // Show the new one
        loadTrack(url); 
    }
    
    // Tell all markers to update their buttons right now
    refreshAllMarkerPopups();
};

/**------------------------------------------------------------
 * refreshes the button state and regenerate popup-HTML 
 *-----------------------------------------------------------*/
function refreshAllMarkerPopups() {
    map.eachLayer((layer) => {
        if (layer instanceof L.Marker && layer.options.activityData) {
            const p = layer.options.activityData;
            const idx = layer._idx;
            
            // We need to re-generate the popup content string 
            const newContent = getPopupHTML(p, idx); 
            layer.setPopupContent(newContent);
        }
    });
}

/**------------------------------------------------------------
 * shows the optional .md (markdown) file
 *-----------------------------------------------------------*/
function openStory(reportUrl) {
    // Tell marked to treat single line breaks as real <br> tags
    marked.setOptions({
        breaks: true
    });

    fetch(reportUrl)
        .then(response => response.text())
        .then(markdownText => {
            const rawHtml = marked.parse(markdownText);
            const formattedHtml = rawHtml.replace(
                /<h2>(.*?)\s*--:\s*(.*?)<\/h2>/g,
                '<h2 style="display:flex; justify-content:space-between; align-items:baseline; gap:1rem;"><span>$1</span><span style="white-space:nowrap;">$2</span></h2>'
            );
            document.getElementById('report-popup-content').innerHTML = formattedHtml;
            document.getElementById('report-popup').classList.remove('hidden');
        });
}

//------------------------------------------------------------------
// Helper to keep code DRY (Don't Repeat Yourself)
// Copy the HTML building logic from createMarker into this function
// the buttons and the image and the title and the activity
//------------------------------------------------------------------
function getPopupHTML(p, idx) {
    const activityKey = normalizeActivityKey(p.activity);
    const isKnown = Object.prototype.hasOwnProperty.call(ICONS_MAP, activityKey);
    const displayIcon = isKnown ? ICONS_MAP[activityKey] : '❓';
    
    // THE STATE CHECK: Is this track currently visible?
    const active = !!loadedTracks[idx]; 

    // Status helpers
    const hasAlbum = (p.album && p.album.startsWith('http'));
    const hasReport = (p.report && p.report.trim().length > 0);

    // Dynamischen Pfad für den Bericht via getAssetBase generieren
    const reportUrl = hasReport ? `${getAssetBase(p.year)}/${p.report.trim()}` : '';

    // --- DYNAMISCHER LINKER BUTTON (ALBUM UND/ODER BERICHT) ---
    let leftBtnHtml = '';

    if (hasAlbum && hasReport) {
        // Fall 1: BEIDES DA (Wir splitten den Platz für zwei schmale Buttons im Popup)
        leftBtnHtml = `
            <div class="flex-1 flex gap-1">
                <a href="${p.album}" target="_blank" class="flex-1 bg-sky-600 text-white no-underline text-[14px] font-bold rounded flex items-center justify-center p-1 py-[4px] leading-none" title="Album">📸</a>
                <button onclick="openStory('${reportUrl}')" class="flex-1 bg-amber-600 text-white text-[14px] font-bold rounded flex items-center justify-center p-1 py-[4px] leading-none" title="Story">📝</button>
            </div>`;
    } else if (hasAlbum) {
        // Fall 2: NUR ALBUM
        leftBtnHtml = `
            <a href="${p.album}" target="_blank" class="flex-1 bg-sky-600 text-white no-underline text-[10px] font-bold rounded flex items-center justify-center p-2 py-[4px] leading-none">
                <span class="text-[14px] mr-1">📸</span> Album
            </a>`;
    } else if (hasReport) {
        // Fall 3: NUR BERICHT
        leftBtnHtml = `
            <button onclick="openStory('${reportUrl}')" class="flex-1 bg-amber-600 text-white text-[10px] font-bold rounded flex items-center justify-center p-2 py-[4px] leading-none">
                <span class="text-[14px] mr-1">📝</span> Story
            </button>`;
    } else {
        // Fall 4: NICHTS DA (Ausgegrauter Platzhalter)
        leftBtnHtml = `
            <div class="flex-1 bg-gray-300 text-gray-500 text-[10px] font-bold rounded flex items-center justify-center p-2 py-[4px] leading-none cursor-not-allowed">
                <span class="text-[12px] mr-1">🚫</span> void
            </div>`;
    }

    // Track actions
    const hasTrack = (p.gpx && p.gpx.length > 5);
    let trackBtnHtml;
    
    if (!hasTrack) {
        trackBtnHtml = `<button type="button" class="flex-1 p-2 py-[4px] bg-gray-300 cursor-not-allowed text-white text-[10px] font-bold rounded" disabled><span class="text-[14px] mr-1">🚫</span>No Track</button>`;
    } else if (active) {
        trackBtnHtml = `
            <div class="flex-1 flex gap-1">
                <button type="button" onclick="toggleTrackStats(${idx})" title="Trackstatistik in der Fußleiste anzeigen" class="flex-1 p-1 bg-sky-700 text-white text-[10px] font-bold rounded">📊 Stats</button>
                <button type="button" onclick="loadGpxTrack(${idx})" title="Track ausblenden" class="flex-1 p-1 bg-gray-500 text-white text-[10px] font-bold rounded">❌ Hide</button>
            </div>`;
    } else {
        trackBtnHtml = `<button type="button" onclick="loadGpxTrack(${idx})" class="flex-1 p-2 py-[4px] bg-emerald-700 text-white text-[10px] font-bold rounded"><span class="text-[14px] mr-1">🗺️</span>Track</button>`;
    }

    const imgHtml = (p.img && p.img.length > 4)
        ? `<button type="button" class="photo-popup-image-button" onclick="openPhotoLightbox(this.querySelector('img'))" aria-label="Foto vergrößern">
                <img src="${getAssetBase(p.year)}/${p.img}" class="photo-popup-img" alt="${escapeHtml(p.title || '')}" onerror="this.closest('button').style.display='none'">
            </button>`
        : '';

    // DAS RETURN-TEMPLATE
    return `
        <div class="text-center" style="min-width: 180px;">
            ${imgHtml}
            <div class="popup-title" title="${p.title}">${p.title}</div>
            <div style="font-size: 9px; color: #666; margin-bottom: 8px;">
                <span class="use-noto" style="font-size: 14px;">${displayIcon}</span> ${isKnown ? activityKey : (p.activity || 'unknown')}
            </div>
            <div class="flex flex-row gap-2 justify-center">
                ${leftBtnHtml} 
                
                ${trackBtnHtml}
            </div>
        </div>
    `;
}

/**-----------------------------------------------------------------
 * Populates the sidebar with years from the dataset
 *----------------------------------------------------------------*/
function populateYearSidebar() {
    const tourYears = photoMarkers.map(p => String(p.year || '')).filter(y => /^\d{4}$/.test(y));
    const peakYears = peakRecords.map(getPeakYear).filter(Boolean);
    const yrs = ['All', ...new Set([...tourYears, ...peakYears])].sort((a, b) => a === 'All' ? -1 : b === 'All' ? 1 : Number(b) - Number(a));
    const side = document.getElementById('sidebar-years');
    side.innerHTML = yrs.map(y => `
        <div class="year-btn ${y === activeYear ? 'active' : ''}" onclick="updateActiveYear('${y}')">
            ${y}
        </div>
    `).join('');
}

function hasTourCoordinates(tour) {
    if (!tour || tour.lat === '' || tour.lon === '' || tour.lat == null || tour.lon == null) return false;
    const lat = Number(tour.lat);
    const lon = Number(tour.lon);
    return Number.isFinite(lat) && lat >= -90 && lat <= 90
        && Number.isFinite(lon) && lon >= -180 && lon <= 180;
}

function hasTourTrack(tour) {
    return !!(tour?.gpx && tour.gpx.length > 5);
}

function canShowTourOnMap(tour) {
    if (hasTourCoordinates(tour) || hasTourTrack(tour)) return true;
    // Collection headers may omit coordinates when their child entries locate the trip.
    return !!(tour?.isCollectionHeader && tour.tripid && photoMarkers.some(sibling =>
        sibling.tripid === tour.tripid && (hasTourCoordinates(sibling) || hasTourTrack(sibling))
    ));
}

/**-----------------------------------------------------------------
 * create the HTML for a Portal Grid Cards
 *----------------------------------------------------------------*/
function createPortalCard(p, idx) {
    const activityKey = normalizeActivityKey(p.activity);
    const displayIcon = ICONS_MAP[activityKey] || '❓';
    
    // --- RESTORED metaHtml DEFINITION ---
    let metaHtml = `<span class="use-noto mr-1.5">${displayIcon}</span>`;
    if (p.tags && p.tags.trim().length > 0) {
        metaHtml += `<span class="text-gray-400 font-normal">${p.tags}</span>`;
    }
    
    // Status helpers
    const hasAlbum = p.album && p.album.startsWith('http');
    const hasReport = p.report && p.report.trim().length > 0; 
    const canShowOnMap = canShowTourOnMap(p);
    
    // --- DYNAMISCHER INHALTS-BLOCK (ALBUM UND/ODER BERICHT) ---
    let contentBlockHtml = '';
    
    // Dynamischen Pfad für den Bericht via getAssetBase generieren
    const reportUrl = hasReport ? `${getAssetBase(p.year)}/${p.report.trim()}` : '';
    
    if (hasAlbum && hasReport) {
        // Fall 1: BEIDES existiert (Button wird gesplittet)
        contentBlockHtml = `
            <div class="flex-1 flex gap-1">
                <a href="${p.album}" target="_blank" class="flex-1 py-2 bg-blue-50 text-blue-600 rounded-lg text-[9px] font-bold text-center flex items-center justify-center gap-0.5 no-underline">📸 Album</a>
                <button onclick="openStory('${reportUrl}')" class="flex-1 py-2 bg-amber-50 text-amber-600 rounded-lg text-[9px] font-bold text-center flex items-center justify-center gap-0.5">📝 Story</button>
            </div>`;
    } else if (hasAlbum) {
        // Fall 2: Nur Album existiert
        contentBlockHtml = `<a href="${p.album}" target="_blank" class="flex-1 py-2 bg-blue-50 text-blue-600 rounded-lg text-[10px] font-bold text-center no-underline">📖 Album</a>`;
    } else if (hasReport) {
        // Fall 3: Nur Bericht existiert
        contentBlockHtml = `<button onclick="openStory('${reportUrl}')" class="flex-1 py-2 bg-amber-50 text-amber-600 rounded-lg text-[10px] font-bold text-center">📝 Story</button>`;
    } else {
        // Fall 4: Gar nichts existiert
        contentBlockHtml = `<div class="flex-1 py-2 bg-gray-50 text-gray-400 rounded-lg text-[10px] font-bold text-center">🚫 NO CONTENT</div>`;
    }
    
    return `
        <div class="portal-card bg-white shadow-sm overflow-hidden flex flex-col h-full hover:shadow-md transition-all border border-gray-100" data-idx="${idx}">
            <div class="portal-img-container ${canShowOnMap ? 'cursor-pointer' : ''}" ${canShowOnMap ? `onclick="jumpToMap(${idx})"` : ''}>
                <img src="${getAssetBase(p.year)}/${p.img}" 
                    class="w-full h-full object-contain" loading="lazy" onerror="this.style.display='none'">
            </div>
            
            <div class="p-3 flex flex-col flex-grow">
                <h3 class="font-bold text-gray-900 leading-tight mb-1 text-sm line-clamp-2">${p.title}</h3>
                <div class="text-[11px] font-bold text-gray-500 truncate mb-4" title="${p.tags || ''}">
                    ${metaHtml}
                </div>

                <div class="mt-auto flex gap-2">
                    ${contentBlockHtml}
                    
                    <button onclick="${canShowOnMap ? `jumpToMap(${idx})` : ''}" 
                            class="flex-1 py-2 ${canShowOnMap ? 'bg-green-50 text-green-600' : 'bg-gray-100 text-gray-400 cursor-not-allowed'} rounded-lg text-[10px] font-bold">
                        ${canShowOnMap ? '🗺️ MAP' : '🚫 NO MAP'}
                    </button>
                </div>
            </div>
        </div>
    `;
}

let currentRenderId = 0; // Globaler Counter
/**--------------------------------------------------------------------
 * Renders the Portal Grid Cards: in batch mode
 *-------------------------------------------------------------------*/
function renderPortal() {
    const container = document.getElementById('portal-grid');
    if (!container) return;
    
    container.innerHTML = ''; 
    const targets = getFilteredTours('portal');

    // new renderId to avoid duplicate renderings
    const myRenderId = ++currentRenderId;

    let i = 0;
    function processBatch() {
        // PRÜFUNG: Wenn eine neuere Render-ID existiert, brich diesen Batch ab
        if (myRenderId !== currentRenderId) return;

        const end = Math.min(i + 12, targets.length);
        let htmlChunk = '';

        for (; i < end; i++) {
            // We call the detailed function above
            htmlChunk += createPortalCard(targets[i], photoMarkers.indexOf(targets[i]));
        }

        container.insertAdjacentHTML('beforeend', htmlChunk);

        if (i < targets.length) {
            requestAnimationFrame(processBatch);
        } else {
            renderPeakMarkers();
        }
    }
    processBatch();
}

/**
 * Transitions to map, ensures correct year filter, focuses on marker, and auto-loads track
 * @param {array of numbers} idx - Global indices in photoMarkers array
 * Opens a popup only when the selection resolves to one map marker. Multiple markers,
 * including tracks belonging to the same tripid, are shown without opening popups.
 */
function jumpToMap(indices) {
    const idxList = Array.isArray(indices) ? indices : [indices];
    if (idxList.length === 0) return;

    selectedTourIdx = idxList[0];

    // Close the previous tour popup before filters or marker rendering preserve it.
    if (map) {
        map.eachLayer(layer => {
            if (layer instanceof L.Marker) layer.closePopup();
        });
    }

    // 1. YEAR-SYNC (behalten wir bei)
    const years = [...new Set(idxList.map(i => photoMarkers[i]?.year?.toString()).filter(Boolean))];
    if (years.length > 0) {
        const targetYear = years.length === 1 ? years[0] : 'All';
        if (activeYear !== targetYear) window.updateActiveYear(targetYear);
    }

    switchView('map', false);

    setTimeout(() => {
        let finalMarkersToShow = [];
        let processedTrips = new Set();
        let trackIndices = [];

        // 2. ITERATION ÜBER ALLE ÜBERGEBENEN INDIZES
        idxList.forEach(i => {
            const p = photoMarkers[i];
            if (!p) return;

            // CHECK: Ist es ein Collection-Header?
            if (p.isCollectionHeader) {
                // Nur einmal verarbeiten, auch wenn derselbe Trip mehrfach ausgewählt wurde.
                if (!processedTrips.has(p.tripid)) {
                    processedTrips.add(p.tripid);
                    
                    // Alle Einträge dieses Trips finden
                    const albumSiblings = photoMarkers.filter(m => m.tripid === p.tripid);
                    
                    // Koordinaten-Marker zur Liste hinzufügen
                    albumSiblings.forEach(s => {
                        if (hasTourCoordinates(s)) finalMarkersToShow.push(s);
                        
                        // GPX-Track laden (falls vorhanden)
                        const sIdx = photoMarkers.indexOf(s);
                        if (hasTourTrack(s)) trackIndices.push(sIdx);
                        if (hasTourTrack(s) && !loadedTracks[sIdx]) {
                            loadGpxTrack(sIdx, false);
                        }
                    });
                }
            } 
            // ODER: Ist es ein normaler Marker mit Koordinaten?
            else if (hasTourCoordinates(p) || hasTourTrack(p)) {
                if (hasTourCoordinates(p)) finalMarkersToShow.push(p);
                if (hasTourTrack(p)) trackIndices.push(i);
                if (hasTourTrack(p) && !loadedTracks[i]) {
                    loadGpxTrack(i, false);
                }
            }
        });

        // 3. DARSTELLUNG: include loaded GPX bounds before fitting the map
        // Eindeutige Marker sicherstellen (falls ein Marker über Index UND Album kam)
        const uniqueMarkers = [...new Set(finalMarkersToShow)];
        const fitSelection = (attempt = 0) => {
            const tracksStillLoading = trackIndices.some(idx => !loadedTracks[idx]);
            if (tracksStillLoading && attempt < 50) {
                setTimeout(() => fitSelection(attempt + 1), 100);
                return;
            }

            const bounds = L.latLngBounds();
            uniqueMarkers.forEach(marker => bounds.extend([marker.lat, marker.lon]));
            trackIndices.forEach(idx => {
                const trackBounds = loadedTracks[idx]?.group?.getBounds();
                if (trackBounds?.isValid()) bounds.extend(trackBounds);
            });

            if (!bounds.isValid()) return;

            if (uniqueMarkers.length === 0 || uniqueMarkers.length > 1) {
                // Fit track-only trips and multi-point trips without opening a popup.
                map.flyToBounds(bounds, { padding: [80, 80], duration: 1.5 });
                return;
            }

            const p = uniqueMarkers[0];
            const originalIdx = photoMarkers.indexOf(p);
            // A single map marker opens its popup after the marker or its GPX track is in view.
            const openPopup = () => {
                let popupAttempts = 0;
                const tryOpen = () => {
                    const marker = allMarkers[originalIdx];
                    if (marker && map.hasLayer(marker)) {
                        marker.openPopup();
                    } else if (popupAttempts < 10) {
                        popupAttempts++;
                        setTimeout(tryOpen, 100);
                    }
                };
                tryOpen();
            };

            if (trackIndices.length > 0) {
                map.once('moveend', openPopup);
                map.flyToBounds(bounds, { padding: [80, 80], duration: 1.5 });
                return;
            }

            map.flyTo([p.lat, p.lon], 12, { duration: 1.5 });
            map.once('moveend', openPopup);
        };

        fitSelection();
    }, 400);
}

/* -------------------------------------------------------------------------
    * RELOAD DATA: Triggered by the button
    * ------------------------------------------------------------------------*/
window.reloadData = async function() {
    // 1. Get the status label from the bottom of your panel
    const status = document.getElementById('reload-status');
    if (status) {
        status.innerText = "LOADING...";
        status.style.color = "#f59e0b"; // Orange
    }

    // 2. Wipe the current map state
    // We remove the markers manually since we aren't using a cluster group yet
    currentMarkers.forEach(m => map.removeLayer(m));
    currentMarkers = [];
    
    // Clear the tracks using your existing function
    clearAllTracks();
    
    // Empty the data array
    photoMarkers = []; 

    // 3. Trigger the fetch and handle the result
    const refreshLoadedPeaks = peaksLoaded;
    const [toursSuccess, peakResult] = await Promise.all([
        fetchSheetData(),
        refreshLoadedPeaks ? loadPeakData(true) : Promise.resolve(true)
    ]);
    if (status) {
        const success = toursSuccess && peakResult !== null;
        status.innerText = success ? "DONE!" : "ERROR";
        status.style.color = success ? "#10b981" : "#ef4444";
        setTimeout(() => {
            status.innerText = "IDLE";
            status.style.color = "";
        }, 3000);
    }
};

/* -------------------------------------------------------------------------
    * SETUP the view to the first visible Marker. Spot at fixed ZOOM 11
    --------------------------------------------------------------------------*/
window.syncToFirstVisible = function() {
    // 1. Find the first marker that survives current Sidebar filters
    const currentSelection = photoMarkers.filter((p) => {
        const rawAct = normalizeActivityKey(p.activity);
        const activityKey = Object.prototype.hasOwnProperty.call(ICONS_MAP, rawAct) ? rawAct : 'unknown';
        const yearMatch = (activeYear === 'All' || String(p.year || '') === activeYear);
        const filterMatch = activeFilters[activityKey];
        return yearMatch && filterMatch;
    });

    if (currentSelection.length > 0) {
        const leader = currentSelection[0];
        const idx = photoMarkers.indexOf(leader);
        
        // 2. Center and Zoom (using your preferred zoom 11)
        map.flyTo([leader.lat, leader.lon], 11, { duration: 1.5 });

        // 3. Open the popup
        if (allMarkers[idx]) {
            setTimeout(() => allMarkers[idx].openPopup(), 1600);
        }
    }
};

/* -------------------------------------------------------------------------
    * RESIZE EVENT Fix for map not filling the screen on rotation/resize.
    --------------------------------------------------------------------------*/
window.addEventListener('resize', function() {
    // Wait 200ms for the rotation animation to finish
    setTimeout(function() {
        if (map) {
            console.log("Fixing map size...");
            map.invalidateSize();
        }
    }, 200);
});

/* -------------------------------------------------------------------------
    * SETUP EVENTS assigns the handlefunctions to the defined events.
    --------------------------------------------------------------------------*/
function setupEvents() {
    const allActivitiesToggle = document.getElementById('allActivitiesToggle');
    allActivitiesToggle?.addEventListener('change', () => {
        Object.keys(activeFilters).forEach(key => activeFilters[key] = allActivitiesToggle.checked);
        syncActivityFilterControls();
        updateTrackLoadControls();
        executeSearch(activeTxtSearch, false);
    });

    document.querySelectorAll('[data-activity]').forEach(btn => {
        btn.onclick = () => {
            setActivityFilter(btn.dataset.activity);
            syncActivityFilterControls();
            updateTrackLoadControls();
            executeSearch(activeTxtSearch, false);
        };
    });
    syncActivityFilterControls();
    updateTrackLoadControls();
}

function setActivityFilter(activityKey) {
    if (ACTIVITY_FILTER_KEYS.every(key => activeFilters[key])) {
        Object.keys(activeFilters).forEach(key => activeFilters[key] = false);
        activeFilters[activityKey] = true;
        return;
    }

    activeFilters[activityKey] = !activeFilters[activityKey];
    if (ACTIVITY_FILTER_KEYS.every(key => activeFilters[key])) activeFilters.unknown = true;
}

function syncActivityFilterControls() {
    document.querySelectorAll('[data-activity]').forEach(btn => {
        btn.classList.toggle('filter-button-active', !!activeFilters[btn.dataset.activity]);
    });
    const allActivitiesToggle = document.getElementById('allActivitiesToggle');
    if (allActivitiesToggle) {
        allActivitiesToggle.checked = ACTIVITY_FILTER_KEYS.every(key => activeFilters[key]);
    }
}

function setupCoordinatePicker() {
    map.on('click', event => {
        if (existingTrackEditMode && trackEditorMode === 'edit' && trackPointPickerAction === 'insert') {
            L.DomEvent.stop(event.originalEvent);
            insertExistingTrackPoint(event.latlng);
        } else if (existingTrackEditMode && trackEditorMode === 'edit') {
            L.DomEvent.stop(event.originalEvent);
            selectExistingTrackPointNear(event.latlng);
        } else if (trackCreateMode) {
            L.DomEvent.stop(event.originalEvent);
            addTrackCreatePoint(event.latlng);
        } else if (coordinatePickMode || event.originalEvent?.altKey) {
            L.DomEvent.stop(event.originalEvent);
            copyMapCoordinates(event.latlng);
        } else if (coordinateSelectionMarker) {
            clearCoordinatePin();
        }
    });

    map.getContainer().addEventListener('mousedown', event => {
        if (!existingTrackEditMode || trackEditorMode !== 'edit' || trackPointPickerAction === 'insert') return;
        const clickPoint = map.mouseEventToContainerPoint(event);
        const pointIndex = findNearestExistingTrackPoint(clickPoint, 20);
        if (pointIndex < 0) return;

        updateExistingTrackPointSelection(pointIndex);
        trackPointDragActive = true;
        map.dragging.disable();
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        map.getContainer().classList.add('track-point-dragging');
    }, true);

    document.addEventListener('mousemove', event => {
        if (!trackPointDragActive) return;
        const bounds = map.getContainer().getBoundingClientRect();
        const point = map.containerPointToLatLng([
            event.clientX - bounds.left,
            event.clientY - bounds.top
        ]);
        moveExistingTrackPoint(point);
        event.preventDefault();
    });

    document.addEventListener('mouseup', () => {
        finishExistingTrackPointDrag();
    });

    window.addEventListener('blur', () => {
        finishExistingTrackPointDrag();
        map.getContainer().classList.remove('coordinate-alt-pick-mode');
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Alt' && getCurrentView() === 'map') {
            map.getContainer().classList.add('coordinate-alt-pick-mode');
        }
    });
    document.addEventListener('keyup', event => {
        if (event.key === 'Alt') map.getContainer().classList.remove('coordinate-alt-pick-mode');
    });
}

function finishExistingTrackPointDrag() {
    if (!trackPointDragActive) return;
    trackPointDragActive = false;
    map.dragging.enable();
    map.getContainer().classList.remove('track-point-dragging');
    if (existingTrackEditMode) {
        const hint = document.getElementById('existing-track-editor-hint');
        if (hint) hint.textContent = 'Punkt geändert. Einen Trackpunkt anklicken und ziehen; GPX speichern, wenn du fertig bist.';
    }
}

async function copyMapCoordinates(latlng) {
    const latitude = latlng.lat.toFixed(6);
    const longitude = latlng.lng.toFixed(6);
    const coordinateText = `${latitude}\t${longitude}`;
    const status = document.getElementById('coordinate-copy-status');

    if (coordinateSelectionMarker) map.removeLayer(coordinateSelectionMarker);
    const pinIcon = L.divIcon({
        className: 'peak-marker-icon coordinate-pin-icon',
        html: '<span class="peak-map-pin"><span class="peak-pin-head"></span><span class="peak-pin-needle"></span></span>',
        iconSize: [18, 25],
        iconAnchor: [9, 24]
    });
    coordinateSelectionMarker = L.marker(latlng, {
        icon: pinIcon,
        zIndexOffset: 2000,
        keyboard: false,
        bubblingMouseEvents: false,
        title: `Ausgewählte Koordinate ${latitude}, ${longitude}`
    }).addTo(map).bindTooltip(`${latitude}, ${longitude}`, {
        permanent: true,
        direction: 'top',
        offset: [0, -20],
        className: 'coordinate-pin-label'
    });
    updateCoordinatePickButton();

    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(coordinateText);
        } else {
            const temporaryInput = document.createElement('textarea');
            temporaryInput.value = coordinateText;
            temporaryInput.style.position = 'fixed';
            temporaryInput.style.opacity = '0';
            document.body.appendChild(temporaryInput);
            temporaryInput.select();
            const copied = document.execCommand('copy');
            temporaryInput.remove();
            if (!copied) throw new Error('Clipboard copy was denied');
        }
        lastCopiedCoordinates = `${latitude}, ${longitude}`;
        updateCoordinatePickButton();
        updateCoordinateCopyStatus();
    } catch (error) {
        console.error('Coordinate copy failed:', error);
        if (status) status.textContent = 'Clipboard-Zugriff nicht verfügbar';
    }
}

window.clearCoordinatePin = function(updateStatus = true) {
    if (!coordinateSelectionMarker) return;
    map.removeLayer(coordinateSelectionMarker);
    coordinateSelectionMarker = null;
    updateCoordinatePickButton();
    if (updateStatus) updateCoordinateCopyStatus('Marker gelöscht.');
};

window.toggleCoordinatePickMode = function() {
    if (coordinateSelectionMarker) {
        coordinatePickMode = false;
        clearCoordinatePin();
    } else {
        coordinatePickMode = true;
        updateCoordinatePickButton();
    }
    const mapContainer = map?.getContainer();
    mapContainer?.classList.toggle('coordinate-pick-mode', coordinatePickMode);
    updateCoordinateCopyStatus();
};

function updateCoordinatePickButton() {
    const button = document.getElementById('coordinate-pick-mode');
    if (button) {
        const hasMarker = !!coordinateSelectionMarker;
        button.textContent = hasMarker ? '✕ Marker löschen' : '📍 Marker setzen';
        button.title = lastCopiedCoordinates
            ? `Clipboard enthält: ${lastCopiedCoordinates}`
            : 'Koordinatenmarker setzen';
        button.setAttribute('aria-pressed', String(coordinatePickMode || hasMarker));
        button.classList.toggle('filter-button-active', coordinatePickMode || hasMarker);
    }
}

function updateCoordinateCopyStatus(fallbackMessage) {
    const status = document.getElementById('coordinate-copy-status');
    if (!status) return;
    if (lastCopiedCoordinates) {
        status.textContent = `📋 Kopiert: ${lastCopiedCoordinates}`;
    } else if (fallbackMessage) {
        status.textContent = fallbackMessage;
    } else {
        status.textContent = coordinatePickMode
            ? 'Tippen, um Lat und Lon zu kopieren.'
            : 'Alt + Linksklick kopiert Lat und Lon.';
    }
}

function updateTrackCreateControls() {
    const modeButton = document.getElementById('track-create-mode-btn');
    const undoButton = document.getElementById('track-undo-btn');
    const downloadButton = document.getElementById('track-download-btn');
    const count = trackCreatePoints.length;
    const metrics = document.getElementById('track-create-metrics');
    let distance = 0;
    for (let index = 1; index < count; index++) {
        distance += trackCreatePoints[index - 1].distanceTo(trackCreatePoints[index]);
    }

    if (metrics) {
        const distanceText = distance >= 1000 ? `${(distance / 1000).toFixed(2)} km` : `${Math.round(distance)} m`;
        const elevations = trackCreatePoints.map(point => point.elevation);
        const hasElevations = count >= 2 && elevations.every(Number.isFinite);
        let elevationText = 'Höhendaten ausstehend';
        if (hasElevations) {
            let ascent = 0;
            let descent = 0;
            for (let index = 1; index < elevations.length; index++) {
                const change = elevations[index] - elevations[index - 1];
                if (change > 0) ascent += change;
                else descent -= change;
            }
            elevationText = `↑ ${Math.round(ascent)} m · ↓ ${Math.round(descent)} m (ca.)`;
        } else if (trackCreateElevationState === 'loading') {
            elevationText = 'Höhendaten werden geladen…';
        } else if (trackCreateElevationState === 'error') {
            elevationText = 'Höhendaten nicht verfügbar';
        } else if (count < 2) {
            elevationText = '↑ – m · ↓ – m';
        }
        metrics.textContent = `Distanz ${distanceText} · ${elevationText}`;
    }

    if (modeButton) {
        modeButton.textContent = trackCreateMode ? 'Kartenklicks beenden' : 'Wegpunkte auf Karte setzen';
        modeButton.classList.toggle('filter-button-active', trackCreateMode);
    }
    if (undoButton) undoButton.disabled = count === 0;
    if (downloadButton) downloadButton.disabled = count < 2 || trackCreateElevationState === 'loading';
}

function scheduleTrackCreateElevationLookup() {
    window.clearTimeout(trackCreateElevationTimer);
    const requestId = ++trackCreateElevationRequest;
    if (trackCreatePoints.length < 2) {
        trackCreatePoints.forEach(point => { point.elevation = null; });
        trackCreateElevationState = 'idle';
        updateTrackCreateControls();
        return;
    }

    trackCreatePoints.forEach(point => { point.elevation = null; });
    trackCreateElevationState = 'loading';
    updateTrackCreateControls();
    trackCreateElevationTimer = window.setTimeout(async () => {
        try {
            const elevations = [];
            for (let start = 0; start < trackCreatePoints.length; start += 50) {
                const batch = trackCreatePoints.slice(start, start + 50);
                const params = new URLSearchParams({
                    latitude: batch.map(point => point.lat.toFixed(5)).join(','),
                    longitude: batch.map(point => point.lng.toFixed(5)).join(',')
                });
                const response = await fetch(`https://api.open-meteo.com/v1/elevation?${params}`);
                if (!response.ok) throw new Error(`Höhenabfrage fehlgeschlagen (HTTP ${response.status})`);
                const data = await response.json();
                if (!Array.isArray(data.elevation) || data.elevation.length !== batch.length
                    || !data.elevation.every(Number.isFinite)) {
                    throw new Error('Der Höhendienst lieferte unvollständige Höhenwerte');
                }
                elevations.push(...data.elevation);
            }
            if (requestId !== trackCreateElevationRequest) return;
            trackCreatePoints.forEach((point, index) => { point.elevation = elevations[index]; });
            trackCreateElevationState = 'ready';
        } catch (error) {
            if (requestId !== trackCreateElevationRequest) return;
            console.error('Track elevation lookup failed:', error);
            trackCreateElevationState = 'error';
        }
        updateTrackCreateControls();
    }, 350);
}

window.openTrackEditor = function() {
    const dock = document.getElementById('track-editor-dock');
    if (!dock) return;
    dock.classList.remove('hidden');
    dock.classList.toggle('stats-footer-visible', !document.getElementById('track-stats-footer')?.classList.contains('hidden'));
    updateExistingTrackSelect();
    window.setTrackEditorMode('new');
    updateTrackCreateControls();
};

window.setTrackEditorMode = function(mode) {
    if (mode !== 'new' && mode !== 'edit') return;
    if (trackCreateMode) {
        trackCreateMode = false;
        map.getContainer().classList.remove('track-create-mode');
    }
    if (trackEditorMode === 'new' && mode !== 'new') {
        trackCreateMode = false;
    }
    trackEditorMode = mode;
    document.getElementById('track-editor-new-panel')?.classList.toggle('hidden', mode !== 'new');
    document.getElementById('track-editor-edit-panel')?.classList.toggle('hidden', mode !== 'edit');
    document.getElementById('track-editor-new-mode')?.classList.toggle('active', mode === 'new');
    document.getElementById('track-editor-edit-mode')?.classList.toggle('active', mode === 'edit');
    document.getElementById('track-editor-new-mode')?.setAttribute('aria-pressed', String(mode === 'new'));
    document.getElementById('track-editor-edit-mode')?.setAttribute('aria-pressed', String(mode === 'edit'));
    map?.getContainer().classList.toggle('track-create-mode', mode === 'new' && trackCreateMode);
    if (mode !== 'edit') {
        trackPointPickerAction = null;
        map?.getContainer().classList.remove('track-point-picker-active');
    }
    updateTrackCreateControls();
};

window.toggleTrackCreateMode = function() {
    trackCreateMode = !trackCreateMode;
    if (trackCreateMode && coordinatePickMode) {
        toggleCoordinatePickMode();
    }
    map.getContainer().classList.toggle('track-create-mode', trackCreateMode);
    updateTrackCreateControls();
};

function addTrackCreatePoint(latlng) {
    trackCreatePoints.push(latlng);

    const marker = L.marker(latlng, {
        icon: L.divIcon({
            className: 'track-create-marker',
            html: '<span></span>',
            iconSize: [8, 8],
            iconAnchor: [4, 4]
        }),
        zIndexOffset: 2100,
        title: 'Track-Wegpunkt',
        keyboard: false
    }).addTo(map);
    trackCreateMarkers.push(marker);

    if (trackCreatePolyline) {
        trackCreatePolyline.setLatLngs(trackCreatePoints);
    } else {
        trackCreatePolyline = L.polyline(trackCreatePoints, {
            color: '#ef4444',
            weight: 5,
            opacity: 0.9
        }).addTo(map);
    }
    scheduleTrackCreateElevationLookup();
    updateTrackCreateControls();
}

window.undoTrackPoint = function() {
    if (!trackCreatePoints.length) return;
    trackCreatePoints.pop();
    const marker = trackCreateMarkers.pop();
    if (marker) map.removeLayer(marker);
    if (trackCreatePolyline) trackCreatePolyline.setLatLngs(trackCreatePoints);
    scheduleTrackCreateElevationLookup();
    updateTrackCreateControls();
}

window.clearCreatedTrack = function() {
    window.clearTimeout(trackCreateElevationTimer);
    trackCreateElevationRequest++;
    trackCreateElevationState = 'idle';
    trackCreatePoints = [];
    trackCreateMarkers.forEach(marker => map.removeLayer(marker));
    trackCreateMarkers = [];
    if (trackCreatePolyline) {
        map.removeLayer(trackCreatePolyline);
        trackCreatePolyline = null;
    }
    trackCreateMode = false;
    map.getContainer().classList.remove('track-create-mode');
    updateTrackCreateControls();
};

window.downloadCreatedTrack = function() {
    if (trackCreatePoints.length < 2) return;

    const points = trackCreatePoints.map((point, index) => {
        const lat = point.lat.toFixed(6);
        const lon = point.lng.toFixed(6);
        const elevation = Number.isFinite(point.elevation) ? `<ele>${Math.round(point.elevation)}</ele>` : '';
        return `      <trkpt lat="${lat}" lon="${lon}">${elevation}<name>${index + 1}</name></trkpt>`;
    }).join('\n');
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n`
        + `<gpx version="1.1" creator="Alpine Retrospektive" xmlns="http://www.topografix.com/GPX/1/1">\n`
        + `  <trk><name>Erstellter Track</name><trkseg>\n`
        + `${points}\n`
        + `  </trkseg></trk>\n`
        + `</gpx>\n`;

    const blob = new Blob([gpx], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `track-${new Date().toISOString().slice(0, 10)}.gpx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
};

function updateExistingTrackSelect() {
    const select = document.getElementById('edit-existing-track-select');
    if (!select) return;

    const previousValue = select.value;
    select.replaceChildren();

    const indices = Object.keys(loadedTracks)
        .map(Number)
        .filter(idx => Number.isInteger(idx) && !!photoMarkers[idx]?.gpx);

    if (!indices.length) {
        select.add(new Option('Kein Track geladen', ''));
        select.disabled = true;
        const loadButton = document.getElementById('edit-existing-track-btn');
        if (loadButton) loadButton.disabled = true;
        updateLoadedTrackStats('');
        return;
    }

    select.disabled = false;
    const loadButton = document.getElementById('edit-existing-track-btn');
    if (loadButton) loadButton.disabled = false;
    indices.forEach(idx => {
        const tour = photoMarkers[idx];
        const label = `${tour.title || 'Unbenannter Track'} — ${tour.gpx}`;
        select.add(new Option(label, String(idx)));
    });

    if (indices.some(idx => String(idx) === previousValue)) {
        select.value = previousValue;
    } else if (selectedTourIdx !== null && indices.includes(selectedTourIdx)) {
        select.value = String(selectedTourIdx);
    } else {
        select.value = String(indices[0]);
    }
    updateLoadedTrackStats(select.value);
}

function formatTrackDuration(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) return 'keine Zeitdaten';
    const totalMinutes = Math.round(milliseconds / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

function getGpxPointChildText(element, localName) {
    const child = Array.from(element.children).find(item => item.localName === localName);
    return child?.textContent?.trim() || '';
}

function getGpxTrackSegments(xml) {
    const segments = Array.from(xml.getElementsByTagNameNS('*', 'trkseg'))
        .map(segment => Array.from(segment.children).filter(point => point.localName === 'trkpt'));
    if (segments.length) return segments;

    const routes = Array.from(xml.getElementsByTagNameNS('*', 'rte'))
        .map(route => Array.from(route.children).filter(point => point.localName === 'rtept'));
    if (routes.length) return routes;

    const points = Array.from(xml.getElementsByTagNameNS('*', 'trkpt'));
    return points.length ? [points] : [];
}

function getMedian(values) {
    if (!values.length) return NaN;
    const sortedValues = [...values].sort((a, b) => a - b);
    const middleIndex = Math.floor(sortedValues.length / 2);
    return sortedValues.length % 2
        ? sortedValues[middleIndex]
        : (sortedValues[middleIndex - 1] + sortedValues[middleIndex]) / 2;
}

function getPointDistanceMeters(firstPoint, secondPoint) {
    return L.latLng(firstPoint.lat, firstPoint.lng).distanceTo([secondPoint.lat, secondPoint.lng]);
}

async function fetchWithTimeout(url, timeoutMs = 8000) {
    const controller = new AbortController();
    let timeoutId;
    try {
        return await Promise.race([
            fetch(url, { signal: controller.signal }),
            new Promise((resolve, reject) => {
                timeoutId = setTimeout(() => {
                    controller.abort();
                    reject(new Error(`Anfrage nach ${Math.round(timeoutMs / 1000)} Sekunden abgebrochen`));
                }, timeoutMs);
            })
        ]);
    } finally {
        clearTimeout(timeoutId);
    }
}

async function updateLoadedTrackStats(index, output = document.getElementById('loaded-track-stats')) {
    if (!output) return;
    const requestId = Number(output.dataset.statsRequest || 0) + 1;
    output.dataset.statsRequest = String(requestId);
    const tour = photoMarkers[index];
    if (!loadedTracks[index] || !tour?.gpx) {
        output.textContent = 'Lade einen Track, um seine Statistik anzuzeigen.';
        return;
    }

    output.textContent = 'Trackstatistik wird berechnet…';
    try {
        const response = await fetch(`${getAssetBase(tour.year)}/${tour.gpx}`);
        if (!response.ok) throw new Error(`GPX konnte nicht geladen werden (HTTP ${response.status})`);
        const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
        if (xml.querySelector('parsererror')) throw new Error('GPX enthält kein gültiges XML');
        if (output.dataset.statsRequest !== String(requestId) || !output.isConnected) return;

        const segments = getGpxTrackSegments(xml).map(segment => segment.map(element => {
            const lat = Number(element.getAttribute('lat'));
            const lng = Number(element.getAttribute('lon'));
            const elevationText = getGpxPointChildText(element, 'ele');
            const timeText = getGpxPointChildText(element, 'time');
            const parsedTime = timeText ? Date.parse(timeText) : NaN;
            return {
                lat,
                lng,
                gpxElevation: elevationText ? Number(elevationText) : NaN,
                elevation: elevationText ? Number(elevationText) : NaN,
                time: Number.isFinite(parsedTime) ? parsedTime : NaN,
                demElevation: NaN,
                positionSuspect: false,
                elevationSuspect: false
            };
        }).filter(point => Number.isFinite(point.lat) && Number.isFinite(point.lng)
            && Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180));
        const allPoints = segments.flat();
        if (!allPoints.length) throw new Error('GPX enthält keine gültigen Trackkoordinaten');
        let nextPointIndex = 0;
        segments.forEach((segment, segmentIndex) => {
            let distanceAlongSegment = 0;
            segment.forEach((point, pointIndex) => {
                if (pointIndex > 0) {
                    distanceAlongSegment += getPointDistanceMeters(segment[pointIndex - 1], point);
                }
                point.trackIndex = nextPointIndex++;
                point.segmentIndex = segmentIndex;
                point.distanceAlongSegment = distanceAlongSegment;
            });
        });

        let demReferenceError = false;
        const trackUrl = `${getAssetBase(tour.year)}/${tour.gpx}`;
        let demReferenceSamples = trackElevationReferenceCache.get(trackUrl);
        if (!demReferenceSamples) {
            try {
                const sampleCount = Math.min(100, allPoints.length);
                const sampleIndexes = [...new Set(Array.from({ length: sampleCount }, (_, sampleIndex) =>
                    sampleCount === 1
                        ? 0
                        : Math.round(sampleIndex * (allPoints.length - 1) / (sampleCount - 1))
                ))];
                const referencePoints = sampleIndexes.map(pointIndex => allPoints[pointIndex]);
                const params = new URLSearchParams({
                    latitude: referencePoints.map(point => point.lat.toFixed(5)).join(','),
                    longitude: referencePoints.map(point => point.lng.toFixed(5)).join(',')
                });
                const elevationResponse = await fetchWithTimeout(`https://api.open-meteo.com/v1/elevation?${params}`);
                if (!elevationResponse.ok) {
                    throw new Error(`Höhenreferenz fehlgeschlagen (HTTP ${elevationResponse.status})`);
                }
                const elevationData = await elevationResponse.json();
                if (!Array.isArray(elevationData.elevation)
                    || elevationData.elevation.length !== referencePoints.length
                    || !elevationData.elevation.every(Number.isFinite)) {
                    throw new Error('Der Höhendienst lieferte unvollständige Referenzhöhen');
                }
                demReferenceSamples = sampleIndexes.map((pointIndex, sampleIndex) => ({
                    pointIndex,
                    elevation: elevationData.elevation[sampleIndex]
                }));
                trackElevationReferenceCache.set(trackUrl, demReferenceSamples);
            } catch (error) {
                console.error('Track elevation reference lookup failed:', error);
                demReferenceSamples = null;
                demReferenceError = true;
            }
        }
        if (demReferenceSamples) {
            demReferenceSamples.forEach(sample => {
                allPoints[sample.pointIndex].demElevation = sample.elevation;
            });
            segments.forEach(segment => {
                const segmentSamples = demReferenceSamples
                    .map(sample => ({
                        point: allPoints[sample.pointIndex],
                        elevation: sample.elevation
                    }))
                    .filter(sample => sample.point.segmentIndex === segment[0]?.segmentIndex)
                    .sort((first, second) =>
                        first.point.distanceAlongSegment - second.point.distanceAlongSegment
                    );
                if (segmentSamples.length < 2) return;
                let rightSampleIndex = 1;
                segment.forEach(point => {
                    if (point.distanceAlongSegment < segmentSamples[0].point.distanceAlongSegment
                        || point.distanceAlongSegment > segmentSamples[segmentSamples.length - 1].point.distanceAlongSegment) {
                        return;
                    }
                    while (rightSampleIndex < segmentSamples.length - 1
                        && segmentSamples[rightSampleIndex].point.distanceAlongSegment < point.distanceAlongSegment) {
                        rightSampleIndex++;
                    }
                    const rightSample = segmentSamples[rightSampleIndex];
                    const leftSample = segmentSamples[rightSampleIndex - 1];
                    const distanceRange = rightSample.point.distanceAlongSegment - leftSample.point.distanceAlongSegment;
                    const progress = distanceRange > 0
                        ? (point.distanceAlongSegment - leftSample.point.distanceAlongSegment) / distanceRange
                        : 0;
                    point.demElevation = leftSample.elevation
                        + (rightSample.elevation - leftSample.elevation) * progress;
                });
            });
        }
        if (output.dataset.statsRequest !== String(requestId) || !output.isConnected) return;

        const endpointPoints = [...new Set([allPoints[0], allPoints[allPoints.length - 1]])];
        const missingEndpoints = endpointPoints.filter(point => !Number.isFinite(point.elevation));
        let estimatedEndpoints = 0;
        let endpointElevationError = false;
        if (missingEndpoints.length) {
            if (demReferenceSamples) {
                missingEndpoints.forEach(point => {
                    point.elevation = point.demElevation;
                });
                estimatedEndpoints = missingEndpoints.length;
            } else {
                try {
                    const params = new URLSearchParams({
                        latitude: missingEndpoints.map(point => point.lat.toFixed(5)).join(','),
                        longitude: missingEndpoints.map(point => point.lng.toFixed(5)).join(',')
                    });
                    const elevationResponse = await fetchWithTimeout(`https://api.open-meteo.com/v1/elevation?${params}`);
                    if (!elevationResponse.ok) throw new Error(`Höhenabfrage fehlgeschlagen (HTTP ${elevationResponse.status})`);
                    const elevationData = await elevationResponse.json();
                    if (!Array.isArray(elevationData.elevation)
                        || elevationData.elevation.length !== missingEndpoints.length
                        || !elevationData.elevation.every(Number.isFinite)) {
                        throw new Error('Der Höhendienst lieferte unvollständige Höhenwerte');
                    }
                    missingEndpoints.forEach((point, pointIndex) => {
                        point.elevation = elevationData.elevation[pointIndex];
                    });
                    estimatedEndpoints = missingEndpoints.length;
                } catch (error) {
                    console.error('Endpoint elevation lookup failed:', error);
                    endpointElevationError = true;
                }
            }
        }
        if (output.dataset.statsRequest !== String(requestId) || !output.isConnected) return;

        const activity = normalizeActivityKey(tour.activity);
        const maximumPlausibleSpeeds = {
            ski: 50,
            piste: 50,
            bike: 35,
            'bike+hike': 35,
            hike: 18,
            scramble: 18,
            climb: 18,
            alpine: 18
        };
        const maximumPlausibleSpeed = maximumPlausibleSpeeds[activity] || 30;
        segments.forEach(segment => {
            for (let pointIndex = 1; pointIndex < segment.length - 1; pointIndex++) {
                const previous = segment[pointIndex - 1];
                const point = segment[pointIndex];
                const next = segment[pointIndex + 1];
                const incomingSeconds = (point.time - previous.time) / 1000;
                const outgoingSeconds = (next.time - point.time) / 1000;
                if (!(incomingSeconds > 0) || !(outgoingSeconds > 0)) continue;

                const incomingDistance = getPointDistanceMeters(previous, point);
                const outgoingDistance = getPointDistanceMeters(point, next);
                const chordDistance = getPointDistanceMeters(previous, next);
                const incomingSpeed = incomingDistance / incomingSeconds;
                const outgoingSpeed = outgoingDistance / outgoingSeconds;
                const detourDistance = incomingDistance + outgoingDistance;
                if (incomingSpeed > maximumPlausibleSpeed
                    && outgoingSpeed > maximumPlausibleSpeed
                    && detourDistance > Math.max(100, chordDistance * 2.5)) {
                    point.positionSuspect = true;
                }
            }

            segment.forEach((point, pointIndex) => {
                if (!Number.isFinite(point.elevation) || point.positionSuspect) return;
                const nearbyPoints = segment
                    .slice(Math.max(0, pointIndex - 3), Math.min(segment.length, pointIndex + 4))
                    .filter((nearbyPoint, nearbyIndex) => {
                        const actualIndex = Math.max(0, pointIndex - 3) + nearbyIndex;
                        return actualIndex !== pointIndex
                            && Number.isFinite(nearbyPoint.elevation)
                            && !nearbyPoint.positionSuspect;
                    });
                if (nearbyPoints.length < 4) return;

                const nearbyElevations = nearbyPoints.map(nearbyPoint => nearbyPoint.elevation);
                const localMedian = getMedian(nearbyElevations);
                const localMad = getMedian(nearbyElevations.map(elevation => Math.abs(elevation - localMedian)));
                const elevationDeviation = Math.abs(point.elevation - localMedian);
                const localOutlier = elevationDeviation >= Math.max(20, localMad * 3);

                const nearbyResiduals = nearbyPoints
                    .filter(nearbyPoint => Number.isFinite(nearbyPoint.demElevation))
                    .map(nearbyPoint => nearbyPoint.elevation - nearbyPoint.demElevation);
                let demOutlier = false;
                if (Number.isFinite(point.demElevation) && nearbyResiduals.length >= 4) {
                    const residualMedian = getMedian(nearbyResiduals);
                    const residualMad = getMedian(nearbyResiduals.map(residual => Math.abs(residual - residualMedian)));
                    const residualDeviation = Math.abs((point.elevation - point.demElevation) - residualMedian);
                    demOutlier = residualDeviation >= Math.max(25, residualMad * 3)
                        && elevationDeviation >= 15;
                }
                point.elevationSuspect = localOutlier || demOutlier;
            });
        });

        let distance = 0;
        let duration = 0;
        segments.forEach(segment => {
            const reliablePositionPoints = segment.filter(point => !point.positionSuspect);
            for (let pointIndex = 1; pointIndex < reliablePositionPoints.length; pointIndex++) {
                distance += getPointDistanceMeters(reliablePositionPoints[pointIndex - 1], reliablePositionPoints[pointIndex]);
            }
            const timedPoints = segment.filter(point => Number.isFinite(point.time));
            for (let pointIndex = 1; pointIndex < timedPoints.length; pointIndex++) {
                const elapsed = timedPoints[pointIndex].time - timedPoints[pointIndex - 1].time;
                if (elapsed > 0) duration += elapsed;
            }
        });

        let rawGain = 0;
        let rawLoss = 0;
        let cleanedGain = 0;
        let cleanedLoss = 0;
        let filteredGain = 0;
        let filteredLoss = 0;
        let hasRawElevation = false;
        let hasFilteredElevation = false;
        let positionSuspectCount = 0;
        let elevationSuspectCount = 0;
        let cleanedPointCount = 0;
        const smoothingPointSpacingFactors = {
            bike: 0.5,
            'bike+hike': 1,
            hike: 2
        };
        const smoothingPointSpacingFactor = smoothingPointSpacingFactors[activity] ?? 1;
        const smoothingRadii = [];
        segments.forEach(segment => {
            const rawElevations = segment
                .map(point => point.gpxElevation)
                .filter(Number.isFinite);
            if (rawElevations.length) hasRawElevation = true;
            for (let sampleIndex = 1; sampleIndex < rawElevations.length; sampleIndex++) {
                const change = rawElevations[sampleIndex] - rawElevations[sampleIndex - 1];
                if (change > 0) rawGain += change;
                else rawLoss -= change;
            }

            const elevationSamples = [];
            const cleanedElevations = [];
            const pointSpacings = [];
            let distanceAlongSegment = 0;
            let previousPoint = null;
            segment.forEach(point => {
                if (point.positionSuspect) positionSuspectCount++;
                if (point.elevationSuspect) elevationSuspectCount++;
                if (point.positionSuspect || point.elevationSuspect) cleanedPointCount++;
            });
            segment.forEach(point => {
                if (previousPoint) {
                    const pointSpacing = getPointDistanceMeters(previousPoint, point);
                    distanceAlongSegment += pointSpacing;
                    if (pointSpacing > 0) pointSpacings.push(pointSpacing);
                }
                if (Number.isFinite(point.gpxElevation) && !point.positionSuspect && !point.elevationSuspect) {
                    cleanedElevations.push(point.gpxElevation);
                }
                if (Number.isFinite(point.elevation) && !point.positionSuspect && !point.elevationSuspect) {
                    elevationSamples.push({ distance: distanceAlongSegment, elevation: point.elevation });
                }
                previousPoint = point;
            });

            for (let sampleIndex = 1; sampleIndex < cleanedElevations.length; sampleIndex++) {
                const change = cleanedElevations[sampleIndex] - cleanedElevations[sampleIndex - 1];
                if (change > 0) cleanedGain += change;
                else cleanedLoss -= change;
            }

            if (!elevationSamples.length) return;
            hasFilteredElevation = true;
            const medianPointSpacing = getMedian(pointSpacings);
            const elevationSmoothingRadiusMeters = Number.isFinite(medianPointSpacing)
                ? medianPointSpacing * smoothingPointSpacingFactor
                : 0;
            smoothingRadii.push(elevationSmoothingRadiusMeters);
            let windowStart = 0;
            let windowEnd = 0;
            const smoothedElevations = elevationSamples.map((sample, sampleIndex) => {
                while (sample.distance - elevationSamples[windowStart].distance > elevationSmoothingRadiusMeters) {
                    windowStart++;
                }
                windowEnd = Math.max(windowEnd, sampleIndex + 1);
                while (windowEnd < elevationSamples.length
                    && elevationSamples[windowEnd].distance - sample.distance <= elevationSmoothingRadiusMeters) {
                    windowEnd++;
                }
                const nearbyElevations = elevationSamples
                    .slice(windowStart, windowEnd)
                    .map(item => item.elevation)
                    .sort((a, b) => a - b);
                return nearbyElevations[Math.floor(nearbyElevations.length / 2)];
            });

            const firstSample = elevationSamples[0];
            const lastSample = elevationSamples[elevationSamples.length - 1];
            const firstSegmentPoint = segment[0];
            const lastSegmentPoint = segment[segment.length - 1];
            const closedLoop = firstSegmentPoint && lastSegmentPoint
                && !firstSegmentPoint.positionSuspect && !lastSegmentPoint.positionSuspect
                && !firstSegmentPoint.elevationSuspect && !lastSegmentPoint.elevationSuspect
                && Number.isFinite(firstSegmentPoint.elevation) && Number.isFinite(lastSegmentPoint.elevation)
                && getPointDistanceMeters(firstSegmentPoint, lastSegmentPoint) <= 20;
            const loopElevation = closedLoop
                ? (firstSegmentPoint.elevation + lastSegmentPoint.elevation) / 2
                : null;
            const firstTargetElevation = loopElevation ?? firstSample.elevation;
            const lastTargetElevation = loopElevation ?? lastSample.elevation;
            const firstOffset = firstTargetElevation - smoothedElevations[0];
            const lastOffset = lastTargetElevation - smoothedElevations[smoothedElevations.length - 1];
            const distanceRange = lastSample.distance - firstSample.distance;
            const balancedElevations = smoothedElevations.map((elevation, sampleIndex) => {
                const progress = distanceRange > 0
                    ? (elevationSamples[sampleIndex].distance - firstSample.distance) / distanceRange
                    : sampleIndex / Math.max(1, smoothedElevations.length - 1);
                return elevation + firstOffset + (lastOffset - firstOffset) * progress;
            });

            for (let sampleIndex = 1; sampleIndex < balancedElevations.length; sampleIndex++) {
                const change = balancedElevations[sampleIndex] - balancedElevations[sampleIndex - 1];
                if (change > 0) filteredGain += change;
                else filteredLoss -= change;
            }
        });
        const distanceText = Number.isFinite(distance)
            ? distance >= 1000 ? `${(distance / 1000).toFixed(2)} km` : `${Math.round(distance)} m`
            : '–';
        const rawElevationText = hasRawElevation
            ? `GPX roh ↑ ${Math.round(rawGain)} m / ↓ ${Math.round(rawLoss)} m`
            : 'GPX roh ↑ – m / ↓ – m';
        const cleanedPointNote = `${cleanedPointCount} ${cleanedPointCount === 1 ? 'Punkt' : 'Punkte'} ausgeschlossen${elevationSuspectCount ? ', ggf. Seilbahn' : ''}`;
        const cleanedElevationText = hasRawElevation && cleanedPointCount
            ? `bereinigt (${cleanedPointNote}) ↑ ${Math.round(cleanedGain)} m / ↓ ${Math.round(cleanedLoss)} m`
            : '';
        const filteredElevationText = hasFilteredElevation
            ? `geglättet (±${Math.round(getMedian(smoothingRadii))} m) ca. ↑ ${Math.round(filteredGain)} m / ↓ ${Math.round(filteredLoss)} m`
            : 'geglättet ↑ – m / ↓ – m';
        const durationText = duration > 0 ? formatTrackDuration(duration) : 'keine Zeitdaten';
        const elevationNote = estimatedEndpoints
            ? ` · fehlende Endhöhe${estimatedEndpoints > 1 ? 'n' : ''} via Open-Meteo ergänzt`
            : endpointElevationError ? ' · Endhöhe nicht verfügbar' : '';
        const qualityNote = positionSuspectCount || elevationSuspectCount
            ? ` · ${positionSuspectCount} Positions- und ${elevationSuspectCount} Höhen-Ausreißer erkannt`
            : '';
        const referenceNote = demReferenceError ? ' · Open-Meteo-Referenz nicht verfügbar' : '';
        const elevationTexts = [rawElevationText, cleanedElevationText, filteredElevationText].filter(Boolean);
        output.textContent = `Distanz ${distanceText} · ${elevationTexts.join(' · ')} · Dauer ${durationText}${elevationNote}${qualityNote}${referenceNote}`;
    } catch (error) {
        if (output.dataset.statsRequest !== String(requestId) || !output.isConnected) return;
        console.error('Loaded track statistics failed:', error);
        output.textContent = `Trackstatistik nicht verfügbar: ${error.message}`;
    }
}

window.toggleTrackStats = function(index) {
    const track = loadedTracks[index];
    if (!track) return;
    const footer = document.getElementById('track-stats-footer');
    const output = document.getElementById('track-stats-footer-values');
    const title = document.getElementById('track-stats-footer-title');
    if (!footer || !output || !title) return;

    if (!footer.classList.contains('hidden') && footer.dataset.trackIndex === String(index)) {
        window.hideTrackStats();
        return;
    }

    footer.dataset.trackIndex = String(index);
    title.textContent = photoMarkers[index]?.title || 'Trackstatistik';
    output.textContent = 'Trackstatistik wird berechnet…';
    footer.classList.remove('hidden');
    document.getElementById('track-editor-dock')?.classList.add('stats-footer-visible');
    updateLoadedTrackStats(index, output);
};

window.hideTrackStats = function() {
    const footer = document.getElementById('track-stats-footer');
    footer?.classList.add('hidden');
    if (footer) delete footer.dataset.trackIndex;
    document.getElementById('track-editor-dock')?.classList.remove('stats-footer-visible');
};

function styleExistingTrackSource(layer, styles) {
    if (typeof layer.eachLayer === 'function') {
        layer.eachLayer(child => styleExistingTrackSource(child, styles));
    } else if (typeof layer.setStyle === 'function' && layer.options) {
        const style = {};
        ['color', 'opacity', 'weight', 'fillColor', 'fillOpacity', 'dashArray', 'lineCap', 'lineJoin'].forEach(key => {
            if (layer.options[key] !== undefined) style[key] = layer.options[key];
        });
        styles.push({
            layer,
            style
        });
        layer.setStyle({ color: '#6b7280', opacity: 0.35, fillOpacity: 0.15 });
    }
}

function restoreExistingTrackSource() {
    existingTrackSourceStyles.forEach(({ layer, style }) => layer.setStyle(style));
    if (existingTrackSource) {
        existingTrackSourceDecorators.forEach(decorator => existingTrackSource.group.addLayer(decorator));
    }
    existingTrackSourceStyles = [];
    existingTrackSourceDecorators = [];
    existingTrackSource = null;
}

function updateExistingTrackPolyline() {
    existingTrackPolyline.setLatLngs(existingTrackPoints.map(point => [point.lat, point.lng]));
    existingTrackArrowDecorator?.setPaths(existingTrackPolyline);
}

window.editExistingLoadedTrack = async function() {
    if (!isLocal) return;

    const select = document.getElementById('edit-existing-track-select');
    const selected = select ? Number(select.value) : selectedTourIdx;
    const idx = Number.isInteger(selected) && loadedTracks[selected] ? selected : null;
    if (idx === null || !photoMarkers[idx]?.gpx) {
        window.alert('Bitte zuerst einen oder mehrere GPX-Tracks laden und einen Track auswählen.');
        return;
    }

    const p = photoMarkers[idx];
    const filename = p.gpx;
    const url = `${getAssetBase(p.year)}/${filename}`;

    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const xmlText = await response.text();
        const xml = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (xml.querySelector('parsererror')) throw new Error('GPX ist kein gültiges XML');

        clearExistingTrackEdit();
        existingTrackXml = xml;
        existingTrackFilename = filename;

        const trkpts = Array.from(xml.querySelectorAll('trkpt'));
        existingTrackPoints = trkpts.map(element => {
            const lat = Number(element.getAttribute('lat'));
            const lng = Number(element.getAttribute('lon'));
            return { lat, lng, element };
        }).filter(point => Number.isFinite(point.lat) && Number.isFinite(point.lng));

        if (existingTrackPoints.length < 2) throw new Error('GPX enthält weniger als zwei Wegpunkte');

        existingTrackEditMode = true;
        map.getContainer().classList.add('track-point-edit-active');
        existingTrackSource = loadedTracks[idx];
        styleExistingTrackSource(existingTrackSource.layer, existingTrackSourceStyles);
        Object.values(existingTrackSource.group._layers).forEach(layer => {
            if (typeof layer.setPatterns === 'function') {
                existingTrackSourceDecorators.push(layer);
                existingTrackSource.group.removeLayer(layer);
            }
        });
        existingTrackPolyline = L.polyline(
            existingTrackPoints.map(point => [point.lat, point.lng]),
            { color: '#dc2626', weight: 6, opacity: 1, lineJoin: 'round', lineCap: 'round', interactive: false }
        ).addTo(map);
        existingTrackArrowDecorator = L.polylineDecorator(existingTrackPolyline, {
            patterns: [{
                repeat: 30,
                symbol: L.Symbol.arrowHead({
                    pixelSize: 5,
                    polygon: false,
                    pathOptions: { color: '#ffffff', weight: 2.5, opacity: 1, interactive: false }
                })
            }]
        }).addTo(map);
        document.getElementById('existing-track-point-controls')?.classList.remove('hidden');
        document.getElementById('existing-track-editor-hint').textContent =
            'Punkt anklicken und ziehen. Ein einfacher Klick wählt ihn aus; „Punkt hinzufügen“ setzt einen neuen Punkt hinter den ausgewählten.';
        document.getElementById('save-existing-track-btn')?.removeAttribute('disabled');
        updateExistingTrackPointSelection(0);
    } catch (error) {
        console.error('Existing track edit failed:', error);
        window.alert(`Track konnte nicht geladen werden: ${error.message}`);
    }
};

function updateExistingTrackPointSelection(index) {
    if (!existingTrackPoints.length) return;
    selectedExistingTrackPoint = Math.max(0, Math.min(existingTrackPoints.length - 1, index));
    trackPointPickerAction = null;
    map.getContainer().classList.remove('track-point-picker-active');
    document.getElementById('insert-track-point-btn')?.classList.remove('active');
    const point = existingTrackPoints[selectedExistingTrackPoint];

    existingTrackMarkers.forEach(marker => map.removeLayer(marker));
    existingTrackMarkers = [];
    selectedExistingTrackMarker = L.marker([point.lat, point.lng], {
        icon: L.divIcon({
            className: 'track-edit-active-marker',
            html: '<span></span>',
            iconSize: [32, 32],
            iconAnchor: [16, 16]
        }),
        bubblingMouseEvents: false,
        zIndexOffset: 2300,
        keyboard: false,
        title: `GPX-Wegpunkt ${selectedExistingTrackPoint + 1}`
    }).addTo(map);
    existingTrackMarkers.push(selectedExistingTrackMarker);

    const indexInput = document.getElementById('existing-track-point-index');
    const pointCount = document.getElementById('existing-track-point-count');
    const coordinates = document.getElementById('existing-track-point-coordinates');
    if (indexInput) {
        indexInput.max = String(existingTrackPoints.length);
        indexInput.value = String(selectedExistingTrackPoint + 1);
    }
    if (pointCount) pointCount.textContent = `/ ${existingTrackPoints.length}`;
    if (coordinates) coordinates.textContent = `${point.lat.toFixed(6)}, ${point.lng.toFixed(6)}`;
    const removeButton = document.getElementById('remove-track-point-btn');
    if (removeButton) removeButton.disabled = existingTrackPoints.length <= 1;
}

window.startTrackPointPicker = function(action) {
    if (!existingTrackEditMode || action !== 'insert') return;
    if (selectedExistingTrackPoint < 0) {
        const hint = document.getElementById('existing-track-editor-hint');
        if (hint) hint.textContent = 'Wähle zuerst einen Wegpunkt über Nummer oder Karte aus.';
        return;
    }
    if (trackPointPickerAction === action) {
        trackPointPickerAction = null;
        map.getContainer().classList.remove('track-point-picker-active');
        document.getElementById('insert-track-point-btn')?.classList.remove('active');
        return;
    }
    trackPointPickerAction = action;
    document.getElementById('insert-track-point-btn')?.classList.add('active');
    const hint = document.getElementById('existing-track-editor-hint');
    if (hint) hint.textContent = 'Klicke auf die Karte. Der neue Punkt wird nach dem ausgewählten Wegpunkt eingefügt.';
    map.getContainer().classList.add('track-point-picker-active');
}

function findNearestExistingTrackPoint(clickPoint, maxDistance = Infinity) {
    let nearestIndex = -1;
    let nearestDistance = Infinity;

    existingTrackPoints.forEach((point, index) => {
        const screenPoint = map.latLngToContainerPoint([point.lat, point.lng]);
        const distance = clickPoint.distanceTo(screenPoint);
        if (distance < nearestDistance) {
            nearestDistance = distance;
            nearestIndex = index;
        }
    });

    return nearestDistance <= maxDistance ? nearestIndex : -1;
}

function selectExistingTrackPointNear(latlng) {
    const clickPoint = map.latLngToContainerPoint(latlng);
    const nearestIndex = findNearestExistingTrackPoint(clickPoint, 28);
    trackPointPickerAction = null;
    map.getContainer().classList.remove('track-point-picker-active');
    document.getElementById('insert-track-point-btn')?.classList.remove('active');
    if (nearestIndex >= 0) {
        updateExistingTrackPointSelection(nearestIndex);
    } else {
        const hint = document.getElementById('existing-track-editor-hint');
        if (hint) hint.textContent = 'Kein Wegpunkt in der Nähe. Zum Verschieben direkt auf den Trackpunkt klicken und ziehen.';
    }
}

function moveExistingTrackPoint(latlng) {
    const point = existingTrackPoints[selectedExistingTrackPoint];
    if (!point) return;
    point.lat = latlng.lat;
    point.lng = latlng.lng;
    point.element.setAttribute('lat', latlng.lat.toFixed(6));
    point.element.setAttribute('lon', latlng.lng.toFixed(6));
    selectedExistingTrackMarker?.setLatLng(latlng);
    updateExistingTrackPolyline();
    trackPointPickerAction = null;
    map.getContainer().classList.remove('track-point-picker-active');
    const coordinates = document.getElementById('existing-track-point-coordinates');
    if (coordinates) coordinates.textContent = `${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`;
}

function insertExistingTrackPoint(latlng) {
    const selected = existingTrackPoints[selectedExistingTrackPoint];
    if (!selected) return;
    const parent = selected.element.parentNode;
    const newElement = existingTrackXml.createElementNS(selected.element.namespaceURI, 'trkpt');
    newElement.setAttribute('lat', latlng.lat.toFixed(6));
    newElement.setAttribute('lon', latlng.lng.toFixed(6));
    parent.insertBefore(newElement, selected.element.nextSibling);

    const newPoint = { lat: latlng.lat, lng: latlng.lng, element: newElement };
    const newIndex = selectedExistingTrackPoint + 1;
    existingTrackPoints.splice(newIndex, 0, newPoint);
    updateExistingTrackPolyline();
    trackPointPickerAction = null;
    map.getContainer().classList.remove('track-point-picker-active');
    document.getElementById('insert-track-point-btn')?.classList.remove('active');
    updateExistingTrackPointSelection(newIndex);
    const hint = document.getElementById('existing-track-editor-hint');
    if (hint) hint.textContent = 'Wegpunkt hinzugefügt.';
}

window.navigateExistingTrackPoint = function(offset) {
    if (!existingTrackPoints.length) return;
    updateExistingTrackPointSelection(selectedExistingTrackPoint + offset);
};

window.selectExistingTrackPoint = function(value) {
    const index = Number(value) - 1;
    if (!Number.isInteger(index)) return;
    updateExistingTrackPointSelection(index);
};

window.centerOnExistingTrackPoint = function() {
    const point = existingTrackPoints[selectedExistingTrackPoint];
    if (point) map.panTo([point.lat, point.lng]);
};

window.removeExistingTrackPoint = function() {
    if (selectedExistingTrackPoint < 0 || existingTrackPoints.length <= 1) return;
    const removedIndex = selectedExistingTrackPoint;
    existingTrackPoints[removedIndex].element.remove();
    existingTrackPoints.splice(removedIndex, 1);
    updateExistingTrackPolyline();
    updateExistingTrackPointSelection(Math.min(removedIndex, existingTrackPoints.length - 1));
    const hint = document.getElementById('existing-track-editor-hint');
    if (hint) hint.textContent = 'Wegpunkt entfernt.';
};

window.downloadExistingTrack = function() {
    if (!existingTrackXml || !existingTrackFilename) return;
    const sourceTrack = existingTrackSource;
    const sourceTrackIndex = Object.keys(loadedTracks).find(idx => loadedTracks[idx] === sourceTrack);
    const serializer = new XMLSerializer();
    const gpx = serializer.serializeToString(existingTrackXml);
    const blob = new Blob([gpx], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = existingTrackFilename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    clearExistingTrackEdit();
    if (sourceTrackIndex !== undefined) {
        map.removeLayer(sourceTrack.group);
        delete loadedTracks[sourceTrackIndex];
        if (document.getElementById('track-stats-footer')?.dataset.trackIndex === sourceTrackIndex) {
            hideTrackStats();
        }
        refreshAllMarkerPopups();
        renderMarkers();
        updateExistingTrackSelect();
    }
    const hint = document.getElementById('existing-track-editor-hint');
    if (hint) hint.textContent = 'Bearbeitete GPX heruntergeladen; Track und Vorschau wurden von der Karte entfernt.';
};

window.clearExistingTrackEdit = function() {
    finishExistingTrackPointDrag();
    map?.dragging.enable();
    selectedExistingTrackPoint = -1;
    selectedExistingTrackMarker = null;
    existingTrackMarkers.forEach(marker => map.removeLayer(marker));
    existingTrackMarkers = [];
    if (existingTrackPolyline) map.removeLayer(existingTrackPolyline);
    existingTrackPolyline = null;
    existingTrackEditMode = false;
    map?.getContainer().classList.remove('track-point-edit-active', 'track-point-dragging');
    existingTrackXml = null;
    existingTrackFilename = '';
    existingTrackPoints = [];
    document.getElementById('save-existing-track-btn')?.setAttribute('disabled', '');
    document.getElementById('existing-track-point-controls')?.classList.add('hidden');
    const hint = document.getElementById('existing-track-editor-hint');
    if (hint) hint.textContent = 'Wegpunkt anklicken und ziehen. Ein einfacher Klick wählt ihn aus.';
    trackPointPickerAction = null;
    map?.getContainer().classList.remove('track-point-picker-active');
    if (existingTrackArrowDecorator) map.removeLayer(existingTrackArrowDecorator);
    existingTrackArrowDecorator = null;
    restoreExistingTrackSource();
};

window.closeTrackEditor = function() {
    trackCreateMode = false;
    map?.getContainer().classList.remove('track-create-mode');
    clearExistingTrackEdit();
    const dock = document.getElementById('track-editor-dock');
    dock?.classList.add('hidden');
    dock?.classList.remove('stats-footer-visible');
};

/* -------------------------------------------------------------------------
    * LOAD GPX TRACK toggles tracks on and off. Optionally flying to bounds
    --------------------------------------------------------------------------*/
window.loadGpxTrack = function(idx, shouldZoom = true) {
    const p = photoMarkers[idx];
    const url = `${getAssetBase(p.year)}/${p.gpx}`;
    const rawAct = p.activity?.toLowerCase().trim();
    const color = COLORS[normalizeActivityKey(rawAct)] || COLORS['unknown'];

    // 1. Toggle-Logik
    if (loadedTracks[idx]) {
        map.removeLayer(loadedTracks[idx].group);
        delete loadedTracks[idx];
        if (document.getElementById('track-stats-footer')?.dataset.trackIndex === String(idx)) {
            hideTrackStats();
        }
        refreshAllMarkerPopups();
        renderMarkers();
        updateExistingTrackSelect();
        return;
    }

    // 2. Gruppe erstellen
    const trackGroup = L.featureGroup().addTo(map);

    // 3. GPX Layer laden
    const trackLayer = new L.GPX(url, {
        async: true,
        marker_options: { startIconUrl: '', endIconUrl: '' },
        polyline_options: { 
            color: color, 
            weight: 5, 
            opacity: 0.9, 
            lineJoin: 'round',
            interactive: false // Verhindert, dass die Linie Klicks schluckt
        }
    }).on('loaded', e => {
        // Rekursive Funktion für alle Unter-Ebenen (wichtig für mehrere <trk>)
        const addDirectionalArrows = (l) => {
            if (l instanceof L.Polyline) {
                // Wir erstellen keine dashLine mehr, sondern nutzen nur den Decorator
               const arrows = L.polylineDecorator(l, {
                    patterns: [
                        {
                            repeat: 30,     // Alle <repeat> Pixel ein Pfeil (kleinerer Wert = mehr Pfeile)
                            symbol: L.Symbol.arrowHead({
                                pixelSize: 3.9, 
                                polygon: false,
                                pathOptions: { 
                                    color: '#FFFFFF', 
                                    weight: 1.8, 
                                    fillOpacity: 1,
                                    opacity: 1,
                                    interactive: false // click 
                                }
                            })
                        }
                    ]
                });
                
                trackGroup.addLayer(arrows);
                
                // Optional: Den Decorator ganz nach hinten schieben, 
                // damit Marker immer oben liegen
                arrows.bringToBack(); 
                
            } else if (l.eachLayer) {
                l.eachLayer(addDirectionalArrows);
            }
        };
        /*****
        const addDashes = (l) => {
            if (l instanceof L.Polyline) {
                let dashPattern = normalizeActivityKey(p.activity) === 'ski' ? '2, 12' :
                                 (['hike', 'climb', 'scramble', 'alpine'].includes(normalizeActivityKey(p.activity)) ? '10, 10' : '20, 5');
                
                // Weiße Dash-Linie erstellen
                const dashLine = L.polyline(l.getLatLngs(), { 
                    color: '#FFFFFF', 
                    weight: 2, 
                    opacity: 0.8, 
                    dashArray: dashPattern, 
                    lineCap: 'round', 
                    interactive: false 
                });
                
                trackGroup.addLayer(dashLine);
                // Sicherstellen, dass der farbige Track und der Dash HINTER dem Marker liegen
                dashLine.bringToBack();
            } else if (l.eachLayer) {
                l.eachLayer(addDashes);
            }
        };

        addDashes(e.target);
        *****/
       addDirectionalArrows(e.target);
        
        // Den gesamten GPX-Layer nach hinten schieben
        e.target.bringToBack();

        const trackBounds = e.target.getBounds();
        let trackLabel = null;
        if (trackBounds.isValid()) {
            const labelLocation = hasTourCoordinates(p) ? [p.lat, p.lon] : trackBounds.getCenter();
            trackLabel = L.tooltip({
                permanent: true,
                direction: 'right',
                offset: [15, 0],
                className: 'track-label'
            }).setContent(p.title).setLatLng(labelLocation);
            trackGroup.addLayer(trackLabel);
        }

        if (shouldZoom) {
            if (trackBounds.isValid()) map.flyToBounds(trackBounds, { padding: [50, 50] });
        }
        
        loadedTracks[idx] = { group: trackGroup, filename: p.gpx, layer: e.target, label: trackLabel };
        refreshAllMarkerPopups();
        renderMarkers();
        updateExistingTrackSelect();
    });

    trackGroup.addLayer(trackLayer);

    return trackLayer; // for showAllTracks()
};

/* -------------------------------------------------------------------------
    * GET FILTERED TOURS filter the photoMarkers
    * extracted from rendering. alows deviding loading into ad hoc and batch. 
    --------------------------------------------------------------------------*/
function getFilteredTours(targetView = 'map') {
    // Standard Filter logic
    let filtered = photoMarkers.filter(p => {
        const pYear = String(p.year || '');
        const yearMatch = (activeYear === 'All' || pYear === activeYear);
        const searchMatch = matchesTxtSearch(p, activeTxtSearch)
            || (targetView === 'portal' && p.isCollectionHeader && p.tripid
                && photoMarkers.some(sibling =>
                    sibling.tripid === p.tripid && matchesTxtSearch(sibling, activeTxtSearch)
                ));
        const rawAct = normalizeActivityKey(p.activity);
        const activityKey = ICONS_MAP[rawAct] ? rawAct : 'unknown';
        const filterMatch = activeFilters[activityKey];
        
        return yearMatch && searchMatch && filterMatch;
    });

    if (targetView === 'map') {
        // Only return rows that have coordinates for the map markers
        return filtered.filter(hasTourCoordinates);
    }

    // now targetView !==  'map' PORTAL LOGIC: Hide childs of collection
    return filtered.filter(p => {
        // discarded => If no album is provided, always show the card
        //if (!p.album || p.album === "" || p.album === "#") return true;
        
        // filter childs of collection
        return !p.tripid || p.isCollectionHeader;
    });
}

/**
 * Creates a single Leaflet marker with a custom emoji icon and popup.
 * @param {Object} p - The tour data object from photoMarkers.
 * @param {number} idx - The global index in the photoMarkers array.
 * @returns {L.Marker} - The configured Leaflet marker.
 */
function createMarker(p, idx) {
    // Determine Activity and Icon
    const rawAct = normalizeActivityKey(p.activity);
    const activityKey = Object.prototype.hasOwnProperty.call(ICONS_MAP, rawAct) ? rawAct : 'unknown';
    const displayIcon = ICONS_MAP[activityKey] || '❓'; // ? for unknown actitvityKey 

    // Build the Icon (using your divIcon logic)
    const icon = L.divIcon({
        className: `emoji-marker-outer marker-${activityKey.replace('+', '-')}`,
        html: `<span class="emoji-marker-inner">${displayIcon}</span>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14] // half of iconSize for exact centering
    });

    // Create and Bind the Marker
    const m = L.marker([p.lat, p.lon], { 
        icon: icon, 
        zIndexOffset: 1000,
        activityData: p // anchor for refresh
    }).on('click', () => {
        selectedTourIdx = idx;
    })
    .bindPopup(getPopupHTML(p, idx), {
        minWidth: 200,
        maxWidth: 200,
        closeButton: false,
        className: 'custom-tour-popup'
    })
    .bindTooltip(p.title, { 
        direction: 'top', 
        offset: [0, -15],
        opacity: 0.9,
        className: 'hover-title' 
    });

    // Attach the index directly to the marker object so we can find it later
    m._idx = idx;

    return m;
}

/* -------------------------------------------------------------------------
 * HANDLE DEEP LINK extracts and applies the logic of parameterized search
 * Handles links like: ?s=<literal>&view=map|portal or ?re=<regex>&view=map|portal
 --------------------------------------------------------------------------*/
// Am Ende deiner Initialisierung in app.js
function handleDeepLink() {
    const urlParams = new URLSearchParams(window.location.search);
    const regexQuery = urlParams.get('re');
    const literalQuery = urlParams.get('s');
    const query = regexQuery ?? literalQuery;
    const requestedView = urlParams.get('view');
    const deepLinkView = requestedView === 'portal' ? 'portal' : 'map';
    console.log("handleDeepLink::urlParams.get():", query);
    if (!query) return false; // no deepLink-query

    activeSearchMode = regexQuery !== null ? 'regex' : 'literal';
    const searchInput = document.getElementById('txtSearchInput');
    const regexToggle = document.getElementById('regexSearchToggle');
    if (searchInput) searchInput.value = query;
    if (regexToggle) regexToggle.checked = activeSearchMode === 'regex';

    // Search (Modular Filter)
    const matches = photoMarkers.filter(p => matchesTxtSearch(p, query));

    if (matches.length === 1) {
        activeTxtSearch = query;
        showDeepLinkSearch(query);
        const targetIdx = photoMarkers.indexOf(matches[0]);
        showDeepLinkMatch(targetIdx, deepLinkView);
        toggleSidebar('close'); // ensure sidebar is closed
        return true; // link found
    }

    console.log("handleDeepLink::matches.length:", matches.length);
    if ( matches.length > 1) {
        activeTxtSearch = query;
        showDeepLinkSearch(query);
        // Pass all results together; jumpToMap keeps popups closed for multiple map markers.
        const targetIndices = matches.map(m => photoMarkers.indexOf(m));
        showDeepLinkMatch(targetIndices, deepLinkView);
        toggleSidebar('close');
        return true; // link found
    }

    return false; // no match for link
}

/* -------------------------------------------------------------------------
 * Paste the content of s=<search pattern> of a deepLink into the 
 * search box and make it visible.
 * -----------------------------------------------------------------------*/
function showDeepLinkSearch(query) {
    const toolbar = document.getElementById('txtSearchToolbar');
    const searchInput = document.getElementById('txtSearchInput');
    toolbar?.classList.remove('hidden');
    if (searchInput) searchInput.value = query;
}

/* -------------------------------------------------------------------------
 * Show the matched results in the appropriate view (portal|map)
 * -----------------------------------------------------------------------*/
function showDeepLinkMatch(indices, view) {
    if (view === 'map') {
        jumpToMap(indices);
        return;
    }

    const idxList = Array.isArray(indices) ? indices : [indices];
    const years = [...new Set(idxList.map(i => photoMarkers[i]?.year?.toString()).filter(Boolean))];
    if (years.length === 1 && activeYear !== years[0]) {
        window.updateActiveYear(years[0]);
    } else {
        switchView('portal');
    }

    setTimeout(() => {
        const firstCard = document.querySelector(`.portal-card[data-idx="${idxList[0]}"]`);
        firstCard?.scrollIntoView({ block: 'start' });
    }, 0);
}

/* -------------------------------------------------------------------------
    * APPLY power-search clear button
    --------------------------------------------------------------------------*/
window.clearPowerSearch = function() {
    const searchBox = document.getElementById('power-search');
    if (searchBox) searchBox.value = "";
    
    // Wipe any tracks from a previous search
    clearAllTracks(); 
    
    // Clear the URL junk
    const newUrl = window.location.protocol + "//" + window.location.host + window.location.pathname;
    window.history.pushState({path:newUrl}, '', newUrl);

    // Sync back to the first visible marker in the current sidebar view
    syncToFirstVisible();
};

function loadTracksBatch(ignoreFilters) {
    let runningBounds = L.latLngBounds();
    let processedCount = 0;
    const tracksToProcess = photoMarkers.filter((p) => {
        const rawAct = normalizeActivityKey(p.activity);
        const activityKey = Object.prototype.hasOwnProperty.call(ICONS_MAP, rawAct) ? rawAct : 'unknown';
        const yearMatch = (activeYear === 'All' || String(p.year || '') === activeYear);
        const filterMatch = activeFilters[activityKey];
        const searchMatch = matchesTxtSearch(p, activeTxtSearch);
        return (ignoreFilters || (yearMatch && filterMatch && searchMatch)) && p.gpx && p.gpx.length > 5;
    });

    if (tracksToProcess.length === 0) return;

    const finalizeMasterView = () => {
        processedCount++;
        if (processedCount === tracksToProcess.length && runningBounds.isValid()) {
            map.flyToBounds(runningBounds, { padding: [50, 50], duration: 1.5 });
        }
    };

    tracksToProcess.forEach((p) => {
        const idx = photoMarkers.indexOf(p);
        
        if (loadedTracks[idx]) {
            const b = loadedTracks[idx].group.getBounds();
            if (b.isValid()) runningBounds.extend(b);
            finalizeMasterView();
        } else {
            const track = loadGpxTrack(idx, false); 
            
            if (track) {
                track.on('loaded', e => {
                    // Now we know it's safe to grab the bounds
                    const gb = e.target.getBounds();
                    if (gb.isValid()) {
                        runningBounds.extend(gb);
                    }
                    finalizeMasterView();
                });
                track.on('error', () => finalizeMasterView());
            } else {
                finalizeMasterView();
            }
        }
    });
}

function hasActiveTrackFilters() {
    return activeYear !== 'All'
        || Object.values(activeFilters).some(isActive => !isActive)
        || activeTxtSearch.trim() !== '';
}

function updateTrackLoadControls() {
    const button = document.getElementById('load-filtered-tracks-btn');
    const status = document.getElementById('track-filter-status');
    if (!button || !status) return;
    const filtersActive = hasActiveTrackFilters();
    button.disabled = !filtersActive;
    button.classList.toggle('opacity-50', !filtersActive);
    button.classList.toggle('cursor-not-allowed', !filtersActive);
    status.textContent = filtersActive ? 'Filter aktiv' : 'Keine Filter aktiv';
}

window.showFilteredTracks = function() {
    if (!hasActiveTrackFilters()) return;
    loadTracksBatch(false);
};

window.showAllTracks = function() {
    if (!window.confirm('Alle Tracks über alle Jahre und Aktivitäten laden? Dabei werden möglicherweise viele GPX-Dateien heruntergeladen.')) return;
    loadTracksBatch(true);
};

/* -------------------------------------------------------------------------
    * CLEAR ALL TRACKS that are visible
    * Function triggered by gear wheel button!
    --------------------------------------------------------------------------*/	
window.clearAllTracks = function() {
    hideTrackStats();
    // Loop through all currently active track groups
    Object.keys(loadedTracks).forEach(idx => {
        // Use .group because that's where we stored the LayerGroup
        if (loadedTracks[idx] && loadedTracks[idx].group) {
            map.removeLayer(loadedTracks[idx].group);
        }
    });
    // Reset the tracking object so the map "forgets" what was loaded
    loadedTracks = {};
    updateExistingTrackSelect();
    // Refresh the UI/Markers
    refreshAllMarkerPopups();
    renderMarkers();
};

/* -------------------------------------------------------------------------
    * RENDER MARKERS on the map
    * Function drows the activity markers on the map and handles the popUp
    --------------------------------------------------------------------------*/	
function renderMarkers() {
    let openId = null;

    // 1. Get the list of what SHOULD be visible
    const targets = getFilteredTours('map');
    
    // Create a Set of indices for fast lookups
    const targetIndices = new Set(targets.map(p => photoMarkers.indexOf(p)));

    // 2. HIDE markers that are currently out of filter range
    // We don't delete them, we just take them off the map
    currentMarkers.forEach(m => {
        if (m.getPopup().isOpen()) openId = m._idx;
        if (!targetIndices.has(m._idx)) {
            map.removeLayer(m);
        }
    });

    // 3. Update currentMarkers to only include what's still on the map
    currentMarkers = currentMarkers.filter(m => targetIndices.has(m._idx));

    // 4. ADD/SHOW the missing markers in batches
    let i = 0;
    function processBatch() {
        const end = Math.min(i + 30, targets.length);
        
        for (; i < end; i++) {
            const p = targets[i];
            const idx = photoMarkers.indexOf(p);
            
            // DECISION: If it's already in currentMarkers, skip it (it's already on the map)
            if (currentMarkers.some(m => m._idx === idx)) continue;

            // DECISION: If we've never built it before, build it now
            if (!allMarkers[idx]) {
                allMarkers[idx] = createMarker(p, idx);
            }

            // Put the pre-built marker on the map
            allMarkers[idx].addTo(map);
            currentMarkers.push(allMarkers[idx]);

            if (openId === idx) allMarkers[idx].openPopup();
        }

        if (i < targets.length) {
            requestAnimationFrame(processBatch);
        }
    }
    processBatch();
}

function renderPeakMarkers() {
    if (!map) return;
    for (let index = 0; index < peakRecords.length; index++) {
        const peak = peakRecords[index];
        let marker = peakMarkers[index];
        const year = getPeakYear(peak || {});
        const peakFiltersMatch = !filterPeaksByFilters || (
            (activeYear === 'All' || year === activeYear)
            && matchesTxtSearch({ title: peak?.name, tags: peak?.massif, description: [peak?.first_visit, peak?.additional_visit, peak?.hint, peak?.remark].filter(Boolean).join(' ') }, activeTxtSearch)
        );
        const shouldShow = showPeaksOnMap && peak && hasValidPeakCoordinates(peak)
            && peakFiltersMatch;
        if (!shouldShow) {
            if (marker && map.hasLayer(marker)) map.removeLayer(marker);
            continue;
        }
        if (!marker) {
            const icon = L.divIcon({
                className: 'peak-marker-icon',
                html: '<span class="peak-map-pin"><span class="peak-pin-head"></span><span class="peak-pin-needle"></span></span>',
                iconSize: [18, 25],
                iconAnchor: [9, 24]
            });
            peakMarkers[index] = L.marker([peak.lat, peak.lon], { icon, zIndexOffset: 1200 })
                .bindPopup(`<div class="text-center"><strong>${escapeHtml(peak.name)}</strong><div>${escapeHtml(peak.massif)}</div><div>${peak.elevation || ''} m · ${escapeHtml(peak.first_visit)}</div>${peak.additional_visit ? `<div>Additional visit: ${escapeHtml(peak.additional_visit)}</div>` : ''}${peak.hint ? `<p>${escapeHtml(peak.hint)}</p>` : ''}${peak.remark ? `<p>${escapeHtml(peak.remark)}</p>` : ''}</div>`)
                .bindTooltip(peak.name, { direction: 'top', offset: [0, -15], opacity: 0.9, className: 'hover-title' });
            marker = peakMarkers[index];
        }
        if (!map.hasLayer(marker)) marker.addTo(map);
    }
}

//-----------------------------------------
// MAIN: START EVERYTHING
//-----------------------------------------
// MAIN: START EVERYTHING
// loadConfig() already called in index.html before app.js is loaded, so we can use the config here
fetchSheetData()
.then(() => {
    const foundSomething = handleDeepLink(); 
    
    if (!foundSomething) {
        console.log("no DeepLink or nothing found via DeepLink!");
        // force Portal only if nothing found by deepLink
        switchView('portal');
    } else {
        console.log("Deep-Link successful!");
    }
});