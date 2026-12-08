import { createSharedMap } from './shared/map.js';
import {
    calculateTrackStats,
    formatDistance,
    distanceMeters,
    createInsertedPoint,
    movePoint,
    optimizeTrack,
    parseGpx,
    restorePoint,
    serializeGpx,
    smoothDirectedTrack
} from './shared/gpx-core.js';

const elements = Object.fromEntries([
    'file-input', 'open-file', 'inbox-list', 'remove-active-track', 'remove-all-tracks',
    'new-track-button',
    'distance-input', 'precision-input', 'remove-time', 'remove-elevation', 'minify-output',
    'remove-metadata', 'optimization-summary',
    'quality-summary', 'quality-findings-summary', 'hdop-iqr-multiplier', 'hdop-iqr-multiplier-value',
    'dem-difference-limit', 'lookup-dem',
    'apply-dem-elevations', 'remove-all-elevations', 'dem-summary',
    'elevation-profile', 'elevation-profile-grid', 'elevation-profile-line',
    'elevation-profile-dem-points', 'elevation-profile-selection', 'elevation-profile-selection-handles',
    'elevation-profile-selection-start-handle', 'elevation-profile-selection-end-handle',
    'elevation-profile-placeholder',
    'elevation-profile-selection-summary',
    'pick-smoothing-start', 'pick-smoothing-end', 'smoothing-window', 'smoothing-summary',
    'preview-smoothing', 'apply-smoothing', 'clear-smoothing',
    'point-counter', 'point-number', 'track-name-field', 'track-name-input', 'selected-point', 'previous-point',
    'next-point', 'first-point', 'last-point', 'edit-mode-button', 'remove-point',
    'view-preview', 'view-result', 'undo-action',
    'stat-distance', 'stat-elevation', 'stat-elevation-range', 'stat-duration', 'stat-start-time', 'stat-end-time',
    'stat-points', 'stat-removed',
    'change-summary', 'download-button', 'output-filename', 'copy-filename',
    'save-year-button', 'choose-save-folder', 'save-phone-button', 'save-status',
    'map-provider', 'detail-mode', 'zoom-display', 'map', 'map-status'
].map(id => [id, document.getElementById(id)]));

let sharedMap;
let track;
let originalStats;
let selectedPoint;
let selectionMarker;
let coordinatePinMarker;
let profileSelectionLayer;
let originalLayer;
let editedLayer;
let removedLayer;
let directionLayer;
let pointLayer;
let qualityLayer;
let smoothingLayer;
let inboxTrackLayer;
let hasOptimizationPreview = false;
let highHdopOutlierPoints = new Set();
let routeAnchors = { start: null, end: null };
let routePreview;
let smoothingPickType;
let demLookupRequest = 0;
let smoothingMessage;
let inboxItems = [];
let activeInboxItem;
let isCreatedTrack = false;
let isEditMode = false;
let trackElevationTimer;
let trackElevationRequest = 0;
let elevationProfileData = [];
let elevationProfileSelection;
let elevationProfileDragStart;
let demLookupInProgress = false;
let trackTimeZoneStartKey;
let trackTimeFormatter;
let candidateDisplayMode = 'preview';
let undoHistory = [];
let yearDirectoryHints = new Map();
let yearDirectoryRoot;
let directoryHintDatabase;
let appliedMinimumDistance = elements['distance-input'].value;
let optimizationTimer;
let saveFolderInProgress = false;
const MAX_UNDO_STEPS = 30;
const PROFILE_WIDTH = 1000;
const PROFILE_HEIGHT = 150;
const PROFILE_LEFT = 52;
const PROFILE_RIGHT = 12;
const PROFILE_TOP = 9;
const PROFILE_BOTTOM = 24;
const DEM_SAMPLE_SPACING_METERS = 90;
const TRACK_POINT_EXTRA_FIELDS = new Map([
    ['name', 'Name'],
    ['cmt', 'Kommentar'],
    ['desc', 'Beschreibung'],
    ['src', 'Quelle'],
    ['sym', 'Symbol'],
    ['type', 'Typ'],
    ['fix', 'Fix'],
    ['sat', 'Satelliten'],
    ['pdop', 'PDOP'],
    ['vdop', 'VDOP'],
    ['ageofdgpsdata', 'DGPS-Alter'],
    ['dgpsid', 'DGPS-ID']
]);

function openDirectoryHintDatabase() {
    if (directoryHintDatabase) return directoryHintDatabase;
    directoryHintDatabase = new Promise((resolve, reject) => {
        const request = indexedDB.open('gpx-toolbox', 1);
        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains('year-directories')) {
                request.result.createObjectStore('year-directories');
            }
        };
        request.onsuccess = () => {
            request.result.onversionchange = () => request.result.close();
            resolve(request.result);
        };
        request.onerror = () => reject(request.error || new Error('Ordnerhinweise konnten nicht geladen werden.'));
    });
    return directoryHintDatabase;
}

async function loadYearDirectoryHints() {
    if (!window.indexedDB) throw new Error('Dieser Browser unterstützt keine dauerhaften Ordnerhinweise.');
    const database = await openDirectoryHintDatabase();
    const records = await new Promise((resolve, reject) => {
        const transaction = database.transaction('year-directories', 'readonly');
        const request = transaction.objectStore('year-directories').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Ordnerhinweise konnten nicht geladen werden.'));
    });
    const invalidKeys = [];
    records.forEach(record => {
        if (!isDirectoryHandle(record.handle)) {
            invalidKeys.push(record.year);
            return;
        }
        if (record.year === '__root__') yearDirectoryRoot = record.handle;
        else yearDirectoryHints.set(record.year, record.handle);
    });
    if (invalidKeys.length) {
        await new Promise((resolve, reject) => {
            const transaction = database.transaction('year-directories', 'readwrite');
            const store = transaction.objectStore('year-directories');
            invalidKeys.forEach(key => store.delete(key));
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error || new Error('Ungültige Ordnerhinweise konnten nicht entfernt werden.'));
        });
    }
}

function isDirectoryHandle(handle) {
    return Boolean(handle
        && typeof handle.name === 'string'
        && typeof handle.getDirectoryHandle === 'function'
        && typeof handle.getFileHandle === 'function'
        && typeof handle.queryPermission === 'function');
}

async function storeDirectoryHint(key, directoryHandle) {
    try {
        const database = await openDirectoryHintDatabase();
        await new Promise((resolve, reject) => {
            const transaction = database.transaction('year-directories', 'readwrite');
            transaction.objectStore('year-directories').put({ year: key, handle: directoryHandle }, key);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error || new Error('Ordnerhinweis konnte nicht gespeichert werden.'));
            transaction.onabort = () => reject(transaction.error || new Error('Speichern des Ordnerhinweises wurde abgebrochen.'));
        });
        return true;
    } catch (error) {
        console.error('Ordnerhinweis konnte nicht dauerhaft gespeichert werden:', error);
        return false;
    }
}

async function preloadYearDirectoryHint(year) {
    if (!year || yearDirectoryHints.has(year) || !yearDirectoryRoot) return;
    try {
        const directoryHandle = await yearDirectoryRoot.getDirectoryHandle(year);
        yearDirectoryHints.set(year, directoryHandle);
        await storeDirectoryHint(year, directoryHandle);
    } catch (error) {
        if (error.name !== 'NotFoundError') {
            console.error(`Jahresordner ${year} konnte nicht als Startordner geladen werden:`, error);
        }
    }
}

function setStatus(message, isError = false) {
    elements['map-status'].textContent = message;
    elements['map-status'].classList.toggle('error', isError);
}

function renderTrackDirectionArrows() {
    if (!track || !sharedMap || !directionLayer) return;
    directionLayer.clearLayers();
    track.segments.forEach(segment => {
        const activePoints = getActivePoints(segment);
        if (activePoints.length < 2) return;
        const latlngs = activePoints.map(point => [point.lat, point.lng]);
        L.polylineDecorator(L.polyline(latlngs), {
            patterns: [{
                repeat: 30,
                symbol: L.Symbol.arrowHead({
                    pixelSize: 3.9,
                    polygon: false,
                    pathOptions: {
                        color: '#fff',
                        weight: 1.8,
                        fillOpacity: 1,
                        opacity: 1,
                        interactive: false
                    }
                })
            }]
        }).addTo(directionLayer);
    });
}

function getRemovedPointClusters() {
    const clusterRadius = 30;
    const clusters = [];
    const grid = new Map();
    const points = track.segments.flatMap((segment, segmentIndex) =>
        segment.points.flatMap((point, pointIndex) => point.removed
            ? [{ point, segmentIndex, pointIndex, pixel: sharedMap.map.latLngToContainerPoint([point.lat, point.lng]) }]
            : [])
    );

    points.forEach(candidate => {
        const cellX = Math.floor(candidate.pixel.x / clusterRadius);
        const cellY = Math.floor(candidate.pixel.y / clusterRadius);
        let closestCluster;
        let closestDistance = clusterRadius;
        for (let x = cellX - 1; x <= cellX + 1; x++) {
            for (let y = cellY - 1; y <= cellY + 1; y++) {
                for (const cluster of grid.get(`${x}:${y}`) || []) {
                    const distance = candidate.pixel.distanceTo(cluster.center);
                    if (distance < closestDistance) {
                        closestCluster = cluster;
                        closestDistance = distance;
                    }
                }
            }
        }

        if (closestCluster) {
            const oldCellKey = `${closestCluster.cellX}:${closestCluster.cellY}`;
            const oldCell = grid.get(oldCellKey);
            oldCell.splice(oldCell.indexOf(closestCluster), 1);
            if (!oldCell.length) grid.delete(oldCellKey);
            const count = closestCluster.points.length;
            closestCluster.center = L.point(
                (closestCluster.center.x * count + candidate.pixel.x) / (count + 1),
                (closestCluster.center.y * count + candidate.pixel.y) / (count + 1)
            );
            closestCluster.points.push(candidate);
            closestCluster.cellX = Math.floor(closestCluster.center.x / clusterRadius);
            closestCluster.cellY = Math.floor(closestCluster.center.y / clusterRadius);
            const newCellKey = `${closestCluster.cellX}:${closestCluster.cellY}`;
            if (!grid.has(newCellKey)) grid.set(newCellKey, []);
            grid.get(newCellKey).push(closestCluster);
            return;
        }

        const cluster = {
            center: candidate.pixel,
            points: [candidate],
            cellX,
            cellY
        };
        const cellKey = `${cellX}:${cellY}`;
        if (!grid.has(cellKey)) grid.set(cellKey, []);
        grid.get(cellKey).push(cluster);
        clusters.push(cluster);
    });

    return clusters;
}

function renderRemovedPointClusters() {
    if (!track || !sharedMap || !removedLayer) return;
    removedLayer.clearLayers();
    if (candidateDisplayMode !== 'preview') return;

    getRemovedPointClusters().forEach(cluster => {
        const count = cluster.points.length;
        const density = count >= 10 ? 'high' : count >= 4 ? 'medium' : 'low';
        const center = sharedMap.map.containerPointToLatLng(cluster.center);
        const marker = L.marker(center, {
            zIndexOffset: 1500,
            icon: L.divIcon({
                className: `removed-cluster-icon density-${density}`,
                html: `<span aria-hidden="true">${count}</span>`,
                iconSize: [count >= 100 ? 42 : count >= 10 ? 36 : 30, count >= 100 ? 42 : count >= 10 ? 36 : 30],
                iconAnchor: [count >= 100 ? 21 : count >= 10 ? 18 : 15, count >= 100 ? 21 : count >= 10 ? 18 : 15]
            }),
            title: `${count} ${count === 1 ? 'Löschkandidat' : 'Löschkandidaten'}`
        }).addTo(removedLayer);
        marker.on('click', () => {
            if (count === 1) {
                sharedMap.map.setView(center, Math.min(sharedMap.map.getZoom() + 2, sharedMap.map.getMaxZoom()));
                setStatus('Löschkandidat sichtbar. Mit Ctrl-Klick genau diesen Punkt behalten und zur Bearbeitung auswählen.');
                return;
            }
            const nextZoom = Math.min(sharedMap.map.getZoom() + 2, sharedMap.map.getMaxZoom());
            if (nextZoom > sharedMap.map.getZoom()) {
                sharedMap.map.setView(center, nextZoom);
                setStatus(`${count} Löschkandidaten in dieser Gruppe. Weiter zoomen; bei maximalem Zoom öffnet sich eine Liste zur gezielten Auswahl.`);
                return;
            }
            const list = document.createElement('div');
            list.className = 'removed-candidate-list';
            const heading = document.createElement('strong');
            heading.textContent = `${count} nahe Löschkandidaten`;
            list.append(heading);
            setStatus(`${count} nahe beieinanderliegende Löschkandidaten. Wähle „behalten & bearbeiten“, um einen konkreten Punkt wiederherzustellen und im Editor auszuwählen.`);
            cluster.points.forEach(candidate => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'removed-candidate-option';
                button.textContent = `${describeRemovedPoint(candidate.point)} · behalten & bearbeiten`;
                button.addEventListener('click', clickEvent => {
                    L.DomEvent.stop(clickEvent);
                    restoreRemovedPointForEditing(candidate.point);
                });
                list.append(button);
            });
            marker.bindPopup(list, { maxHeight: 220, maxWidth: 280 }).openPopup();
        });
    });
}

function describeRemovedPoint(point) {
    const pointNumber = track.segments.flatMap(segment => segment.points).indexOf(point) + 1;
    return `Punkt ${pointNumber} · ${point.lat.toFixed(6)}, ${point.lng.toFixed(6)}`;
}

function formatTrackPointTime(timestamp) {
    if (!Number.isFinite(timestamp)) return '–';
    return getTrackTimeFormatter().format(new Date(timestamp));
}

function getTrackTimeFormatter() {
    const firstPoint = track?.segments.flatMap(segment => segment.points)[0];
    const locationKey = firstPoint ? `${firstPoint.lat},${firstPoint.lng}` : '';
    if (locationKey !== trackTimeZoneStartKey) {
        trackTimeZoneStartKey = locationKey;
        const timeZone = firstPoint ? window.tzlookup(firstPoint.lat, firstPoint.lng) : undefined;
        trackTimeFormatter = new Intl.DateTimeFormat('de-AT', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
            ...(timeZone ? { timeZone } : {})
        });
    }
    return trackTimeFormatter;
}

function createTrackPointTooltip(point, pointNumber) {
    const tooltip = document.createElement('div');
    tooltip.className = 'track-point-tooltip';
    const title = document.createElement('div');
    title.className = 'track-point-tooltip-title';
    title.textContent = `Punkt ${pointNumber}`;
    tooltip.append(title);

    const fields = [
        ['Koordinaten', `${point.lat.toFixed(6)}, ${point.lng.toFixed(6)}`],
        ['Höhe', Number.isFinite(point.elevation) ? `${Number(point.elevation.toFixed(1))} m` : '–'],
        ['Zeit', formatTrackPointTime(point.time)],
        ['HDOP', Number.isFinite(point.hdop) ? point.hdop.toFixed(2) : '–']
    ];
    if (Number.isFinite(point.demElevation)) {
        fields.push(['DEM-Höhe', `${Math.round(point.demElevation)} m`]);
    }
    for (const child of point.element?.children || []) {
        const label = TRACK_POINT_EXTRA_FIELDS.get(child.localName);
        const value = child.textContent.trim();
        if (label && value) fields.push([label, value]);
        if (child.localName === 'link') {
            const linkText = Array.from(child.children).find(item => item.localName === 'text')?.textContent.trim();
            const linkHref = child.getAttribute('href');
            if (linkText || linkHref) fields.push(['Link', linkText || linkHref]);
        }
        if (child.localName === 'extensions') {
            for (const extension of child.children) {
                const extensionValue = extension.textContent.trim();
                if (extensionValue) fields.push([extension.localName, extensionValue]);
            }
        }
    }

    for (const [label, value] of fields) {
        const row = document.createElement('div');
        row.className = 'track-point-tooltip-row';
        const fieldLabel = document.createElement('span');
        fieldLabel.textContent = label;
        const fieldValue = document.createElement('span');
        fieldValue.textContent = value;
        row.append(fieldLabel, fieldValue);
        tooltip.append(row);
    }
    return tooltip;
}

function restoreRemovedPointForEditing(point) {
    if (!isEditMode) {
        setStatus('Bearbeitungsmodus aktivieren, um einen Löschkandidaten wiederherzustellen.');
        return;
    }
    restoreRemovedPoint(point, `${describeRemovedPoint(point)} behalten. Der Punkt ist jetzt im Trackeditor ausgewählt und kann verschoben werden.`);
    selectPoint(point);
}

function renderTrackPointMarkers() {
    if (!pointLayer || !sharedMap) return;
    pointLayer.clearLayers();
    if (sharedMap.map.getZoom() < 15) return;

    let pointNumber = 0;
    track.segments.forEach(segment => segment.points.forEach(point => {
        if (point.removed) return;
        pointNumber++;
        const marker = L.circleMarker([point.lat, point.lng], {
            radius: 3,
            color: '#fff',
            weight: 1,
            fillColor: '#991b1b',
            fillOpacity: 1,
            className: 'track-point-marker'
        }).addTo(pointLayer);
        marker.bindTooltip(createTrackPointTooltip(point, pointNumber));
        marker.on('click', event => {
            L.DomEvent.stopPropagation(event);
            selectPoint(point);
        });
    }));
}

function getActivePoints(segment) {
    return segment.points.filter(point => !point.removed);
}

function flattenActivePoints() {
    return track?.segments.flatMap(getActivePoints) || [];
}

function formatElevation(value) {
    return Number.isFinite(value) ? `${Math.round(value)} m` : '–';
}

function formatDuration(milliseconds, showZero = false) {
    if (!milliseconds) return showZero ? '0 min' : '–';
    const minutes = Math.round(milliseconds / 60000);
    const hours = Math.floor(minutes / 60);
    return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

function getElevationProfileData() {
    if (!track) return [];
    const pointNumbers = getPointNumbers();
    const profileData = [];
    let distance = 0;
    track.segments.forEach((segment, segmentIndex) => {
        let previousPoint;
        getActivePoints(segment).forEach(point => {
            if (previousPoint) distance += distanceMeters(previousPoint, point);
            profileData.push({
                point,
                pointNumber: pointNumbers.get(point),
                distance,
                segmentIndex
            });
            previousPoint = point;
        });
    });
    return profileData;
}

function getElevationProfileDistance() {
    return elevationProfileData[elevationProfileData.length - 1]?.distance || 0;
}

function getSelectedProfilePoints() {
    if (!elevationProfileSelection || !elevationProfileData.length) return [];
    const start = Math.min(elevationProfileSelection.start, elevationProfileSelection.end);
    const end = Math.max(elevationProfileSelection.start, elevationProfileSelection.end);
    const boundaryToleranceMeters = 0.01;
    const selected = elevationProfileData.filter(item =>
        item.distance >= start - boundaryToleranceMeters
        && item.distance <= end + boundaryToleranceMeters
    );
    if (selected.length) return selected;

    const midpoint = (start + end) / 2;
    const nearest = elevationProfileData.reduce((best, item) =>
        Math.abs(item.distance - midpoint) < Math.abs(best.distance - midpoint) ? item : best
    );
    return [nearest];
}

function getProfileDemSamples() {
    const pointsBySegment = new Map();
    getSelectedProfilePoints().forEach(item => {
        if (!pointsBySegment.has(item.segmentIndex)) pointsBySegment.set(item.segmentIndex, []);
        pointsBySegment.get(item.segmentIndex).push(item);
    });

    const samples = [];
    pointsBySegment.forEach(points => {
        const firstDistance = points[0].distance;
        const lastDistance = points[points.length - 1].distance;
        let targetDistance = Math.ceil(firstDistance / DEM_SAMPLE_SPACING_METERS) * DEM_SAMPLE_SPACING_METERS;
        if (targetDistance > lastDistance) targetDistance = (firstDistance + lastDistance) / 2;
        let pointIndex = 0;
        let lastSampleIndex = -1;
        while (targetDistance <= lastDistance) {
            while (pointIndex + 1 < points.length
                && Math.abs(points[pointIndex + 1].distance - targetDistance)
                    < Math.abs(points[pointIndex].distance - targetDistance)) {
                pointIndex++;
            }
            if (pointIndex !== lastSampleIndex) samples.push(points[pointIndex]);
            lastSampleIndex = pointIndex;
            if (firstDistance === lastDistance) break;
            targetDistance += DEM_SAMPLE_SPACING_METERS;
        }
    });
    return samples;
}

function getProfilePointAtDistance(distance) {
    return elevationProfileData.reduce((closest, item) =>
        Math.abs(item.distance - distance) < Math.abs(closest.distance - distance) ? item : closest
    );
}

function renderMapProfileSelection() {
    if (!profileSelectionLayer) return;
    profileSelectionLayer.clearLayers();
    if (!elevationProfileSelection || !elevationProfileData.length || !sharedMap) return;

    const start = Math.min(elevationProfileSelection.start, elevationProfileSelection.end);
    const end = Math.max(elevationProfileSelection.start, elevationProfileSelection.end);
    const selectedPoints = getSelectedProfilePoints();
    const segments = new Map();
    selectedPoints.forEach(item => {
        if (!segments.has(item.segmentIndex)) segments.set(item.segmentIndex, []);
        segments.get(item.segmentIndex).push(item);
    });
    segments.forEach(points => {
        const latlngs = points.map(item => [item.point.lat, item.point.lng]);
        if (latlngs.length > 1) {
            L.polyline(latlngs, {
                pane: 'profileSelectionPane',
                color: '#facc15',
                weight: 4,
                opacity: 0.9,
                lineCap: 'round',
                lineJoin: 'round',
                interactive: false
            }).addTo(profileSelectionLayer);
        } else if (latlngs.length) {
            L.circleMarker(latlngs[0], {
                pane: 'profileSelectionPane',
                radius: 5,
                color: '#facc15',
                weight: 4,
                fillColor: '#facc15',
                fillOpacity: 0.9,
                interactive: false
            }).addTo(profileSelectionLayer);
        }
    });

    const midpoint = (start + end) / 2;
    const markerPoints = new Map();
    [
        { distance: start, role: 'Start' },
        { distance: midpoint, role: 'Mitte' },
        { distance: end, role: 'Ende' }
    ].forEach(({ distance, role }) => {
        const item = getProfilePointAtDistance(distance);
        if (!markerPoints.has(item.point)) markerPoints.set(item.point, { item, roles: [] });
        markerPoints.get(item.point).roles.push(role);
    });
    markerPoints.forEach(({ item, roles }) => {
        const role = roles.includes('Start') ? 'Start' : roles.includes('Ende') ? 'Ende' : 'Mitte';
        const flagColor = role === 'Start' ? '#16a34a' : role === 'Ende' ? '#dc2626' : '#facc15';
        const icon = document.createElement('span');
        icon.className = 'profile-selection-flag';
        const flag = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        flag.setAttribute('viewBox', '0 0 22 24');
        flag.setAttribute('aria-hidden', 'true');
        const pennant = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        pennant.setAttribute('d', 'M4 3 C9 0 14 7 20 3 V13 C14 17 9 10 4 14 Z');
        pennant.setAttribute('fill', flagColor);
        pennant.setAttribute('stroke', '#172033');
        pennant.setAttribute('stroke-width', '1');
        const pole = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        pole.setAttribute('d', 'M3 2 V23');
        pole.setAttribute('stroke', '#172033');
        pole.setAttribute('stroke-width', '2');
        flag.append(pennant, pole);
        icon.append(flag);
        const iconWidth = 22;
        if (role !== 'Mitte') {
            const elevation = document.createElement('span');
            elevation.className = 'profile-selection-elevation';
            elevation.textContent = formatElevation(item.point.elevation);
            icon.append(elevation);
        }
        L.marker([item.point.lat, item.point.lng], {
            pane: 'profileSelectionPane',
            icon: L.divIcon({
                className: 'profile-selection-marker',
                html: icon,
                iconSize: [iconWidth + (role === 'Mitte' ? 0 : 48), 24],
                iconAnchor: [3, 23]
            }),
            keyboard: false,
            interactive: false
        }).addTo(profileSelectionLayer);
    });

    const center = getProfilePointAtDistance(midpoint);
    sharedMap.map.panTo([center.point.lat, center.point.lng], { animate: false });
}

function createProfileSvgElement(tagName, attributes = {}) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tagName);
    Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, String(value)));
    return element;
}

function renderElevationProfileSelection(plotWidth) {
    const selection = elements['elevation-profile-selection'];
    const selectedPoints = getSelectedProfilePoints();
    const maxDistance = getElevationProfileDistance();
    if (!elevationProfileSelection || !selectedPoints.length) {
        selection.setAttribute('hidden', '');
        elements['elevation-profile-selection-handles'].setAttribute('hidden', '');
        elements['elevation-profile-selection-summary'].textContent = track
            ? 'Im Profil ziehen, um einen DEM-Bereich auszuwählen.'
            : 'Track laden, um das Profil anzuzeigen.';
        elements['lookup-dem'].disabled = true;
        renderMapProfileSelection();
        return;
    }

    const start = Math.min(elevationProfileSelection.start, elevationProfileSelection.end);
    const end = Math.max(elevationProfileSelection.start, elevationProfileSelection.end);
    const xForDistance = distance => PROFILE_LEFT + (distance / Math.max(1, maxDistance)) * plotWidth;
    const xStart = xForDistance(start);
    const xEnd = xForDistance(end);
    selection.removeAttribute('hidden');
    selection.setAttribute('x', String(xStart));
    selection.setAttribute('y', String(PROFILE_TOP));
    selection.setAttribute('width', String(Math.max(2, xEnd - xStart)));
    selection.setAttribute('height', String(PROFILE_HEIGHT - PROFILE_TOP - PROFILE_BOTTOM));
    const handles = elements['elevation-profile-selection-handles'];
    handles.removeAttribute('hidden');
    elements['elevation-profile-selection-start-handle'].setAttribute('x', String(xStart - 3));
    elements['elevation-profile-selection-end-handle'].setAttribute('x', String(xEnd - 3));

    const samples = getProfileDemSamples();
    const newSampleCount = samples.filter(item => !Number.isFinite(item.point.demElevation)).length;
    const previousElevationBySegment = new Map();
    let ascent = 0;
    let descent = 0;
    let hasElevation = false;
    selectedPoints.forEach(item => {
        if (!Number.isFinite(item.point.elevation)) return;
        hasElevation = true;
        const previousElevation = previousElevationBySegment.get(item.segmentIndex);
        if (Number.isFinite(previousElevation)) {
            const change = item.point.elevation - previousElevation;
            if (change > 0) ascent += change;
            else descent -= change;
        }
        previousElevationBySegment.set(item.segmentIndex, item.point.elevation);
    });
    const firstPoint = selectedPoints[0];
    const lastPoint = selectedPoints[selectedPoints.length - 1];
    const pointLabel = firstPoint.pointNumber === lastPoint.pointNumber
        ? `Punkt ${firstPoint.pointNumber}`
        : `Punkte ${firstPoint.pointNumber}–${lastPoint.pointNumber}`;
    const pointCountLabel = selectedPoints.length === 1
        ? '1 Trackpunkt'
        : `${selectedPoints.length} Trackpunkte`;
    const elevationChangeLabel = hasElevation
        ? `↑ ${Math.round(ascent)} m / ↓ ${Math.round(descent)} m`
        : '↑ – / ↓ –';
    elements['elevation-profile-selection-summary'].textContent =
        `${pointLabel} · ${pointCountLabel} · ${elevationChangeLabel} · ${newSampleCount} neue DEM-Stichproben (~90 m)`;
    elements['lookup-dem'].disabled = newSampleCount === 0 || demLookupInProgress;
    renderMapProfileSelection();
}

function renderElevationProfile() {
    elevationProfileData = getElevationProfileData();
    const profilePoints = elevationProfileData.filter(item => Number.isFinite(item.point.elevation));
    const hasElevationProfile = profilePoints.length > 0;
    const placeholder = elements['elevation-profile-placeholder'];
    placeholder.textContent = track
        ? 'Keine GPX-Höhendaten für das Profil vorhanden.'
        : 'Noch kein Profil verfügbar.';
    placeholder.toggleAttribute('hidden', hasElevationProfile);
    elements['elevation-profile-line'].setAttribute('d', '');
    elements['elevation-profile-dem-points'].replaceChildren();
    elements['elevation-profile-grid'].replaceChildren();
    if (!hasElevationProfile) {
        elevationProfileSelection = undefined;
        elements['elevation-profile-selection'].setAttribute('hidden', '');
        elements['elevation-profile-selection-handles'].setAttribute('hidden', '');
        elements['elevation-profile-selection-summary'].textContent = track
            ? 'Keine GPX-Höhendaten zum Auswählen.'
            : 'Track laden, um das Profil anzuzeigen.';
        elements['lookup-dem'].disabled = true;
        renderMapProfileSelection();
        return;
    }

    if (elevationProfileSelection) {
        const totalDistance = getElevationProfileDistance();
        elevationProfileSelection = {
            start: Math.max(0, Math.min(totalDistance, Math.min(
                elevationProfileSelection.start,
                elevationProfileSelection.end
            ))),
            end: Math.max(0, Math.min(totalDistance, Math.max(
                elevationProfileSelection.start,
                elevationProfileSelection.end
            )))
        };
    }

    const values = profilePoints.map(item => item.point.elevation);
    const minimumElevation = values.reduce((minimum, value) => Math.min(minimum, value), Infinity);
    const maximumElevation = values.reduce((maximum, value) => Math.max(maximum, value), -Infinity);
    const elevationPadding = Math.max(5, (maximumElevation - minimumElevation) * 0.05);
    const minimumDisplayElevation = minimumElevation - elevationPadding;
    const maximumDisplayElevation = maximumElevation + elevationPadding;
    const plotWidth = PROFILE_WIDTH - PROFILE_LEFT - PROFILE_RIGHT;
    const plotHeight = PROFILE_HEIGHT - PROFILE_TOP - PROFILE_BOTTOM;
    const maxDistance = Math.max(1, getElevationProfileDistance());
    const xForDistance = distance => PROFILE_LEFT + (distance / maxDistance) * plotWidth;
    const yForElevation = elevation => PROFILE_TOP
        + ((maximumDisplayElevation - elevation) / (maximumDisplayElevation - minimumDisplayElevation)) * plotHeight;
    const grid = elements['elevation-profile-grid'];

    for (let tick = 0; tick <= 4; tick++) {
        const ratio = tick / 4;
        const y = PROFILE_TOP + ratio * plotHeight;
        const elevation = maximumDisplayElevation - ratio * (maximumDisplayElevation - minimumDisplayElevation);
        grid.append(
            createProfileSvgElement('line', { x1: PROFILE_LEFT, x2: PROFILE_WIDTH - PROFILE_RIGHT, y1: y, y2: y }),
            Object.assign(createProfileSvgElement('text', {
                x: PROFILE_LEFT - 7,
                y: y + 4,
                'text-anchor': 'end'
            }), { textContent: `${Math.round(elevation)} m` })
        );
    }
    for (let tick = 0; tick <= 4; tick++) {
        const ratio = tick / 4;
        const x = PROFILE_LEFT + ratio * plotWidth;
        const distance = maxDistance * ratio;
        grid.append(
            createProfileSvgElement('line', { x1: x, x2: x, y1: PROFILE_TOP, y2: PROFILE_TOP + plotHeight }),
            Object.assign(createProfileSvgElement('text', {
                x,
                y: PROFILE_HEIGHT - 4,
                'text-anchor': tick === 0 ? 'start' : tick === 4 ? 'end' : 'middle'
            }), { textContent: distance < 1000 ? `${Math.round(distance)} m` : `${(distance / 1000).toFixed(1)} km` })
        );
    }

    let profilePath = '';
    let drawingSegment = -1;
    let hasPreviousPoint = false;
    elevationProfileData.forEach(item => {
        if (!Number.isFinite(item.point.elevation)) {
            hasPreviousPoint = false;
            return;
        }
        if (item.segmentIndex !== drawingSegment) {
            drawingSegment = item.segmentIndex;
            hasPreviousPoint = false;
        }
        profilePath += `${hasPreviousPoint ? 'L' : 'M'}${xForDistance(item.distance).toFixed(1)},${yForElevation(item.point.elevation).toFixed(1)} `;
        hasPreviousPoint = true;
    });
    elements['elevation-profile-line'].setAttribute('d', profilePath.trim());

    elevationProfileData.forEach(item => {
        if (!Number.isFinite(item.point.demElevation)) return;
        const marker = createProfileSvgElement('circle', {
            class: 'elevation-profile-dem-point',
            cx: xForDistance(item.distance),
            cy: yForElevation(item.point.demElevation),
            r: 3
        });
        const title = createProfileSvgElement('title');
        title.textContent = `Punkt ${item.pointNumber} · DEM ${Math.round(item.point.demElevation)} m`
            + (Number.isFinite(item.point.elevation)
                ? ` · GPX ${Math.round(item.point.elevation)} m · Δ ${Math.round(Math.abs(item.point.elevation - item.point.demElevation))} m`
                : '');
        marker.append(title);
        elements['elevation-profile-dem-points'].append(marker);
    });
    renderElevationProfileSelection(plotWidth);
}

function getProfileClientXForDistance(distance) {
    const bounds = elements['elevation-profile'].getBoundingClientRect();
    if (!bounds.width) return 0;
    const plotWidth = PROFILE_WIDTH - PROFILE_LEFT - PROFILE_RIGHT;
    const chartX = PROFILE_LEFT + (distance / Math.max(1, getElevationProfileDistance())) * plotWidth;
    return bounds.left + (chartX / PROFILE_WIDTH) * bounds.width;
}

function getProfileDistanceAtClientX(clientX) {
    const bounds = elements['elevation-profile'].getBoundingClientRect();
    if (!bounds.width) return 0;
    const chartX = Math.max(PROFILE_LEFT, Math.min(
        PROFILE_WIDTH - PROFILE_RIGHT,
        ((clientX - bounds.left) / bounds.width) * PROFILE_WIDTH
    ));
    const plotWidth = PROFILE_WIDTH - PROFILE_LEFT - PROFILE_RIGHT;
    return ((chartX - PROFILE_LEFT) / plotWidth) * getElevationProfileDistance();
}

function getProfileSelectionDragMode(clientX, distance) {
    if (!elevationProfileSelection) return 'create';
    const start = Math.min(elevationProfileSelection.start, elevationProfileSelection.end);
    const end = Math.max(elevationProfileSelection.start, elevationProfileSelection.end);
    if (end - start < 1) return 'create';

    const nearStart = Math.abs(clientX - getProfileClientXForDistance(start)) <= 10;
    const nearEnd = Math.abs(clientX - getProfileClientXForDistance(end)) <= 10;
    if (nearStart && nearEnd) {
        return Math.abs(clientX - getProfileClientXForDistance(start))
            <= Math.abs(clientX - getProfileClientXForDistance(end))
            ? 'resize-start'
            : 'resize-end';
    }
    if (nearStart) return 'resize-start';
    if (nearEnd) return 'resize-end';
    if (distance > start && distance < end) return 'move';
    return 'create';
}

function updateProfileSelectionAtClientX(clientX) {
    if (!elevationProfileDragStart) return;
    const drag = elevationProfileDragStart;
    const distance = getProfileDistanceAtClientX(clientX);
    const maximumDistance = getElevationProfileDistance();
    if (drag.mode === 'create') {
        elevationProfileSelection = { start: drag.distance, end: distance };
    } else if (drag.mode === 'resize-start') {
        elevationProfileSelection = {
            start: Math.min(distance, drag.end),
            end: drag.end
        };
    } else if (drag.mode === 'resize-end') {
        elevationProfileSelection = {
            start: drag.start,
            end: Math.max(distance, drag.start)
        };
    } else {
        const width = drag.end - drag.start;
        const start = Math.max(0, Math.min(maximumDistance - width, drag.start + distance - drag.distance));
        elevationProfileSelection = { start, end: start + width };
    }
    renderElevationProfileSelection(PROFILE_WIDTH - PROFILE_LEFT - PROFILE_RIGHT);
}

function handleElevationProfilePointerDown(event) {
    if (!elevationProfileData.some(item => Number.isFinite(item.point.elevation))) return;
    event.preventDefault();
    const distance = getProfileDistanceAtClientX(event.clientX);
    const mode = getProfileSelectionDragMode(event.clientX, distance);
    const start = elevationProfileSelection
        ? Math.min(elevationProfileSelection.start, elevationProfileSelection.end)
        : distance;
    const end = elevationProfileSelection
        ? Math.max(elevationProfileSelection.start, elevationProfileSelection.end)
        : distance;
    elevationProfileDragStart = {
        mode,
        distance,
        clientX: event.clientX,
        start,
        end
    };
    if (mode === 'create') elevationProfileSelection = { start: distance, end: distance };
    elements['elevation-profile'].dataset.pointerMode = mode;
    elements['elevation-profile'].setPointerCapture(event.pointerId);
    renderElevationProfileSelection(PROFILE_WIDTH - PROFILE_LEFT - PROFILE_RIGHT);
}

function handleElevationProfilePointerMove(event) {
    if (!elevationProfileDragStart) {
        const distance = getProfileDistanceAtClientX(event.clientX);
        elements['elevation-profile'].dataset.pointerMode =
            getProfileSelectionDragMode(event.clientX, distance);
        return;
    }
    updateProfileSelectionAtClientX(event.clientX);
}

function handleElevationProfilePointerUp(event) {
    if (!elevationProfileDragStart) return;
    const drag = elevationProfileDragStart;
    updateProfileSelectionAtClientX(event.clientX);
    if (drag.mode === 'create' && Math.abs(event.clientX - drag.clientX) < 3) {
        const nearest = elevationProfileData
            .filter(item => Number.isFinite(item.point.elevation))
            .reduce((best, item) =>
                Math.abs(item.distance - drag.distance)
                    < Math.abs(best.distance - drag.distance)
                    ? item
                    : best
            );
        elevationProfileSelection = { start: nearest.distance, end: nearest.distance };
    }
    elevationProfileDragStart = undefined;
    elements['elevation-profile'].dataset.pointerMode =
        getProfileSelectionDragMode(event.clientX, getProfileDistanceAtClientX(event.clientX));
    renderElevationProfileSelection(PROFILE_WIDTH - PROFILE_LEFT - PROFILE_RIGHT);
}

function renderTrack() {
    if (!track || !sharedMap) return;
    const { map } = sharedMap;
    originalLayer?.remove();
    editedLayer?.remove();
    removedLayer?.remove();
    directionLayer?.remove();
    pointLayer?.remove();
    qualityLayer?.remove();
    smoothingLayer?.remove();
    originalLayer = L.layerGroup().addTo(map);
    editedLayer = L.layerGroup().addTo(map);
    removedLayer = L.layerGroup().addTo(map);
    directionLayer = L.layerGroup().addTo(map);
    pointLayer = L.layerGroup().addTo(map);
    qualityLayer = L.layerGroup().addTo(map);
    smoothingLayer = L.layerGroup().addTo(map);

    track.segments.forEach(segment => {
        const allPoints = segment.points
            .filter(point => Number.isFinite(point.originalLat) && Number.isFinite(point.originalLng))
            .map(point => [point.originalLat, point.originalLng]);
        const activePoints = getActivePoints(segment);
        if (candidateDisplayMode === 'preview' && allPoints.length > 1) {
            L.polyline(allPoints, { color: '#475569', weight: 3, opacity: 0.45 }).addTo(originalLayer);
        }
        if (activePoints.length > 1) {
            const activeLatLngs = activePoints.map(point => [point.lat, point.lng]);
            L.polyline(activeLatLngs, {
                color: '#dc2626', weight: 4, opacity: 0.9
            }).addTo(editedLayer);
        }
    });

    renderTrackDirectionArrows();
    renderRemovedPointClusters();
    renderTrackPointMarkers();
    if (selectedPoint?.removed) clearSelection();
    if (selectionMarker && selectedPoint) {
        selectionMarker.setLatLng([selectedPoint.lat, selectedPoint.lng]);
        updateSelectedPoint();
    }
    updateSummary();
    updateQualityReview();
    renderSmoothingPreview();
    updateSmoothingControls();
    updateReviewControls();
}

function renderInboxTracks() {
    if (!inboxTrackLayer || !sharedMap) return;
    inboxTrackLayer.clearLayers();
    inboxItems.forEach((item, index) => {
        if (item === activeInboxItem) return;
        const color = ['#0f766e', '#7c3aed', '#b45309', '#0369a1'][index % 4];
        item.track.segments.forEach(segment => {
            const points = getActivePoints(segment).map(point => [point.lat, point.lng]);
            if (points.length > 1) {
                L.polyline(points, {
                    color,
                    weight: 4,
                    opacity: 0.9,
                    interactive: false,
                    pane: 'inboxTracksPane'
                }).addTo(inboxTrackLayer);
            } else if (points.length === 1) {
                L.circleMarker(points[0], {
                    radius: 4,
                    color,
                    fillColor: '#fff',
                    fillOpacity: 1,
                    weight: 2,
                    interactive: false,
                    pane: 'inboxTracksPane'
                }).addTo(inboxTrackLayer);
            }
        });
    });
}

function updateReviewControls() {
    elements['view-preview'].classList.toggle('active', candidateDisplayMode === 'preview');
    elements['view-result'].classList.toggle('active', candidateDisplayMode === 'result');
    elements['view-preview'].setAttribute('aria-pressed', String(candidateDisplayMode === 'preview'));
    elements['view-result'].setAttribute('aria-pressed', String(candidateDisplayMode === 'result'));
    elements['view-preview'].disabled = !track || !hasOptimizationPreview || isCreatedTrack;
    elements['view-result'].disabled = !track || !hasOptimizationPreview || isCreatedTrack;
    elements['distance-input'].disabled = !track || isCreatedTrack;
    elements['undo-action'].disabled = undoHistory.length === 0;
}

function updateEditorControls() {
    const button = elements['edit-mode-button'];
    const label = isEditMode ? 'Bearbeitungsmodus beenden' : 'Bearbeitungsmodus aktivieren';
    button.disabled = !track;
    button.classList.toggle('active', isEditMode);
    button.setAttribute('aria-pressed', String(isEditMode));
    button.setAttribute('aria-label', label);
    button.title = label;
    elements['remove-point'].disabled = !track || !isEditMode || !selectedPoint;
}

function toggleEditMode() {
    if (!track) return;
    isEditMode = !isEditMode;
    if (selectedPoint) selectPoint(selectedPoint);
    else updateEditorControls();
    setStatus(isEditMode
        ? 'Bearbeitungsmodus aktiv. Punkte können verschoben, eingefügt und entfernt werden.'
        : 'Ansichtsmodus aktiv. Punkte können ausgewählt und angesehen, aber nicht geändert werden.');
}

function captureTrackState() {
    return {
        segments: track.segments.map(segment => ({
            segment,
            points: segment.points.slice(),
            states: new Map(segment.points.map(point => [point, {
                lat: point.lat,
                lng: point.lng,
                originalLat: point.originalLat,
                originalLng: point.originalLng,
                elevation: point.elevation,
                time: point.time,
                removed: point.removed,
                distanceRemoved: point.distanceRemoved,
                qualityRemoved: point.qualityRemoved,
                manualRemoved: point.manualRemoved,
                inserted: point.inserted
            }]))
        })),
        hasOptimizationPreview,
        candidateDisplayMode,
        selectedPoint,
        minimumDistance: appliedMinimumDistance
    };
}

function recordUndoStep() {
    undoHistory.push(captureTrackState());
    if (undoHistory.length > MAX_UNDO_STEPS) undoHistory.shift();
    updateReviewControls();
}

function undoLastStep() {
    const previousState = undoHistory.pop();
    if (!previousState) return;
    previousState.segments.forEach(({ segment, points, states }) => {
        segment.points = points;
        points.forEach(point => Object.assign(point, states.get(point)));
    });
    hasOptimizationPreview = previousState.hasOptimizationPreview;
    candidateDisplayMode = previousState.candidateDisplayMode;
    elements['distance-input'].value = previousState.minimumDistance;
    appliedMinimumDistance = previousState.minimumDistance;
    selectedPoint = previousState.selectedPoint;
    routePreview = null;
    smoothingPickType = undefined;
    smoothingMessage = '';
    activeInboxItem.hasOptimizationPreview = hasOptimizationPreview;
    activeInboxItem.minimumDistance = appliedMinimumDistance;
    selectionMarker?.remove();
    selectionMarker = null;
    renderTrack();
    if (selectedPoint && !selectedPoint.removed) selectPoint(selectedPoint);
    else clearSelection();
    setStatus('Letzten Bearbeitungsschritt rückgängig gemacht.');
}

function setCandidateDisplayMode(mode) {
    candidateDisplayMode = mode;
    renderTrack();
    setStatus(mode === 'preview'
        ? 'Vorschau: entfernte Positionen sind sichtbar.'
        : `Ergebnisansicht: ${countRemovedPoints()} Punkte sind aus der Tracklinie entfernt und werden auch beim Export ausgelassen.`);
}

function countRemovedPoints() {
    return track.segments.reduce(
        (total, segment) => total + segment.points.filter(point => point.removed).length,
        0
    );
}

function countDistanceCandidates() {
    return track.segments.reduce(
        (total, segment) => total + segment.points.filter(point => point.distanceRemoved).length,
        0
    );
}

function updateSummary() {
    if (!track) return;
    const trackPoints = track.segments.flatMap(segment => segment.points);
    const startPoint = trackPoints.find(point => Number.isFinite(point.time));
    let endPoint;
    for (let index = trackPoints.length - 1; index >= 0; index--) {
        if (Number.isFinite(trackPoints[index].time)) {
            endPoint = trackPoints[index];
            break;
        }
    }
    const currentStats = calculateTrackStats(track.segments, {
        includeElevation: !elements['remove-elevation'].checked,
        includeTime: !elements['remove-time'].checked
    });
    let minimumElevation = Infinity;
    let maximumElevation = -Infinity;
    trackPoints.forEach(point => {
        if (point.removed || !Number.isFinite(point.elevation)) return;
        minimumElevation = Math.min(minimumElevation, point.elevation);
        maximumElevation = Math.max(maximumElevation, point.elevation);
    });
    const removedCount = countRemovedPoints();
    elements['stat-distance'].textContent = formatDistance(currentStats.distance);
    elements['stat-elevation'].textContent = currentStats.hasElevation
        ? `↑ ${formatElevation(currentStats.ascent)} / ↓ ${formatElevation(currentStats.descent)}`
        : '–';
    elements['stat-elevation-range'].textContent = currentStats.hasElevation
        ? `${formatElevation(maximumElevation)} / ${formatElevation(minimumElevation)} / ${formatElevation(Math.round(maximumElevation) - Math.round(minimumElevation))}`
        : '–';
    elements['stat-duration'].textContent = formatDuration(currentStats.duration);
    elements['stat-start-time'].textContent = startPoint
        ? `${formatTrackPointTime(startPoint.time)} / ${formatElevation(startPoint.elevation)}`
        : '–';
    elements['stat-end-time'].textContent = endPoint
        ? `${formatTrackPointTime(endPoint.time)} / ${formatElevation(endPoint.elevation)}`
        : '–';
    elements['stat-points'].textContent = String(currentStats.pointCount);
    elements['stat-removed'].textContent = String(removedCount);
    elements['point-counter'].textContent = `${currentStats.pointCount} Punkte`;
    elements['optimization-summary'].textContent = isCreatedTrack
        ? 'Manuell erstellter Track: Keine Punktoptimierung erforderlich.'
        : hasOptimizationPreview
        ? `${countDistanceCandidates()} Abstandskandidaten bei ${elements['distance-input'].value} m Mindestabstand.`
        : 'Mindestabstand einstellen, um die Vorschau zu berechnen.';
    elements['download-button'].disabled = currentStats.pointCount < 2;
    updateSaveControls();
    if (!originalStats) {
        elements['change-summary'].textContent = 'Die Statistik wird nach jeder Korrektur neu berechnet.';
        return;
    }
    const elevationChange = currentStats.hasElevation
        ? `Aufstieg ${Math.round(currentStats.ascent - originalStats.ascent)} m · Abstieg ${Math.round(currentStats.descent - originalStats.descent)} m`
        : originalStats.hasElevation ? 'Höhendaten entfernt' : 'Keine Höhendaten';
    const durationChange = currentStats.hasTime
        ? `Dauer ${currentStats.duration - originalStats.duration < 0 ? '−' : '+'}${formatDuration(Math.abs(currentStats.duration - originalStats.duration), true)}`
        : originalStats.hasTime ? 'Zeitdaten entfernt' : 'Keine Zeitdaten';
    const pointChange = currentStats.pointCount - originalStats.pointCount;
    const pointLabel = Math.abs(pointChange) === 1 ? 'Punkt' : 'Punkte';
    elements['change-summary'].textContent = `Änderung zum Original: ${formatDistance(currentStats.distance - originalStats.distance)} · ${elevationChange} · ${durationChange} · ${pointChange} ${pointLabel}`;
}

function getPointNumbers() {
    const numbers = new Map();
    let number = 0;
    track.segments.forEach(segment => segment.points.forEach(point => {
        numbers.set(point, ++number);
    }));
    return numbers;
}

function getHighHdopOutlierThreshold(values, multiplier) {
    const sortedValues = values.filter(Number.isFinite).sort((first, second) => first - second);
    if (sortedValues.length < 4) return null;

    const quantile = fraction => {
        const position = (sortedValues.length - 1) * fraction;
        const lowerIndex = Math.floor(position);
        const upperIndex = Math.ceil(position);
        return sortedValues[lowerIndex]
            + (sortedValues[upperIndex] - sortedValues[lowerIndex]) * (position - lowerIndex);
    };
    const firstQuartile = quantile(0.25);
    const thirdQuartile = quantile(0.75);
    return thirdQuartile + multiplier * (thirdQuartile - firstQuartile);
}

function updateQualityReview() {
    if (!track) {
        highHdopOutlierPoints.clear();
        elements['quality-summary'].textContent = 'Track laden, um HDOP anzuzeigen.';
        elements['quality-findings-summary'].textContent = 'Hohe HDOP-Ausreißer werden auf der Karte markiert.';
        elements['dem-summary'].textContent = 'DEM-Abgleich noch nicht durchgeführt.';
        elements['lookup-dem'].disabled = true;
        elements['apply-dem-elevations'].disabled = true;
        elements['remove-all-elevations'].disabled = true;
        renderElevationProfile();
        renderQualityIssueMarkers();
        return;
    }

    const allPoints = track.segments.flatMap(segment => segment.points);
    const activePoints = flattenActivePoints();
    const hdopValues = allPoints.map(point => point.hdop).filter(Number.isFinite);
    const missingHdopCount = allPoints.length - hdopValues.length;
    const hdopMinimum = hdopValues.reduce((minimum, value) => Math.min(minimum, value), Infinity);
    const hdopMaximum = hdopValues.reduce((maximum, value) => Math.max(maximum, value), -Infinity);
    elements['quality-summary'].textContent = hdopValues.length
        ? `HDOP min ${hdopMinimum.toFixed(2)} · max ${hdopMaximum.toFixed(2)} · fehlt bei ${missingHdopCount} von ${allPoints.length} Punkten.`
        : `Keine HDOP-Werte in ${allPoints.length} Trackpunkten.`;

    const activeHdopPoints = activePoints.filter(point => Number.isFinite(point.hdop));
    const outlierMultiplier = Number(elements['hdop-iqr-multiplier'].value);
    const outlierThreshold = getHighHdopOutlierThreshold(
        activeHdopPoints.map(point => point.hdop),
        outlierMultiplier
    );
    highHdopOutlierPoints = new Set(outlierThreshold === null
        ? []
        : activeHdopPoints.filter(point => point.hdop > outlierThreshold));
    const highestUnmarkedHdop = activeHdopPoints
        .filter(point => !highHdopOutlierPoints.has(point))
        .reduce((maximum, point) => Math.max(maximum, point.hdop), -Infinity);
    const lowestOutlierHdop = Array.from(highHdopOutlierPoints, point => point.hdop)
        .reduce((minimum, value) => Math.min(minimum, value), Infinity);
    const outlierSeparation = lowestOutlierHdop - highestUnmarkedHdop;
    elements['quality-findings-summary'].textContent = outlierThreshold === null
        ? activeHdopPoints.length
            ? 'Zu wenige aktive HDOP-Werte für eine Ausreißerbewertung (mindestens 4 erforderlich).'
            : 'Keine aktiven HDOP-Werte zum Vergleichen.'
        : highHdopOutlierPoints.size
            ? `Hohe HDOP-Ausreißer: ${highHdopOutlierPoints.size} von ${activeHdopPoints.length} über ${outlierThreshold.toFixed(2)} (Faktor ${outlierMultiplier.toFixed(1)}). Höchster nicht markierter HDOP: ${highestUnmarkedHdop.toFixed(2)}; niedrigster Ausreißer: ${lowestOutlierHdop.toFixed(2)} (Abstand ${outlierSeparation.toFixed(2)}).`
            : `Keine hohen HDOP-Ausreißer (Grenze ${outlierThreshold.toFixed(2)} bei Faktor ${outlierMultiplier.toFixed(1)}; höchster nicht markierter HDOP: ${highestUnmarkedHdop.toFixed(2)}).`;

    const demPoints = allPoints.filter(point => Number.isFinite(point.demElevation));
    const comparablePoints = activePoints.filter(point =>
        Number.isFinite(point.elevation) && Number.isFinite(point.demElevation));
    const differenceLimit = Number(elements['dem-difference-limit'].value);
    const validDifferenceLimit = Number.isFinite(differenceLimit) && differenceLimit >= 10 && differenceLimit <= 1000;
    const divergentPoints = getMarkedDemPoints(activePoints);
    if (demPoints.length) {
        const differences = comparablePoints.map(point => Math.abs(point.elevation - point.demElevation)).sort((a, b) => a - b);
        const medianDifference = differences.length ? differences[Math.floor(differences.length / 2)] : NaN;
        const strongDivergence = divergentPoints.length > Math.max(2, comparablePoints.length * 0.2);
        elements['dem-summary'].textContent =
            `Open-Meteo DEM: ${demPoints.length}/${allPoints.length} Trackpunkte geladen · ${divergentPoints.length} aktive Abweichungen ≥ ${validDifferenceLimit ? differenceLimit : '–'} m`
            + (Number.isFinite(medianDifference) ? ` · mediane Differenz ${Math.round(medianDifference)} m.` : '.')
            + ' Violette Ringe markieren diese Punkte.'
            + (strongDivergence ? ' Viele Höhen weichen stark ab; Höhenübernahme oder Entfernen prüfen.' : '');
    } else {
        elements['dem-summary'].textContent = 'DEM-Abgleich noch nicht durchgeführt.';
    }
    renderElevationProfile();
    elements['apply-dem-elevations'].disabled = divergentPoints.length === 0;
    elements['remove-all-elevations'].disabled = !allPoints.some(point => Number.isFinite(point.elevation));
    renderQualityIssueMarkers();
}

function getMarkedDemPoints(points = flattenActivePoints()) {
    const differenceLimit = Number(elements['dem-difference-limit'].value);
    if (!Number.isFinite(differenceLimit) || differenceLimit < 10 || differenceLimit > 1000) return [];
    return points.filter(point => Number.isFinite(point.elevation)
        && Number.isFinite(point.demElevation)
        && Math.abs(point.elevation - point.demElevation) >= differenceLimit);
}

function renderQualityIssueMarkers() {
    if (!qualityLayer || !sharedMap) return;
    qualityLayer.clearLayers();
    if (!track) return;
    const pointNumbers = getPointNumbers();
    const markedDemPoints = new Set(getMarkedDemPoints());
    flattenActivePoints().forEach(point => {
        const pointNumber = pointNumbers.get(point);
        if (markedDemPoints.has(point)) {
            L.circleMarker([point.lat, point.lng], {
                radius: 10,
                color: '#7c3aed',
                weight: 2,
                fillOpacity: 0,
                bubblingMouseEvents: false,
                className: 'quality-elevation-mark'
            }).bindTooltip(`Punkt ${pointNumber} · GPX ${Math.round(point.elevation)} m · DEM ${Math.round(point.demElevation)} m · Δ ${Math.round(Math.abs(point.elevation - point.demElevation))} m`)
                .on('click', event => {
                    L.DomEvent.stopPropagation(event);
                    selectPoint(point);
                }).addTo(qualityLayer);
        }
        if (highHdopOutlierPoints.has(point)) {
            L.circleMarker([point.lat, point.lng], {
                radius: 7,
                color: '#fff',
                weight: 2,
                fillColor: '#dc2626',
                fillOpacity: 0.98,
                bubblingMouseEvents: false,
                className: 'quality-elevation-mark'
            }).bindTooltip(`Hoher HDOP-Ausreißer · Punkt ${pointNumber} · HDOP ${point.hdop.toFixed(2)}`)
                .on('click', event => {
                    L.DomEvent.stopPropagation(event);
                    selectPoint(point);
                }).addTo(qualityLayer);
        }
    });
}

function findPointSegment(point) {
    return track?.segments.find(segment => segment.points.includes(point));
}

function setSmoothingAnchorPoint(point, type) {
    const segment = findPointSegment(point);
    if (!segment) return;
    routeAnchors[type] = { point, segment };
    smoothingPickType = undefined;
    routePreview = null;
    smoothingMessage = '';
    updateSmoothingControls();
    renderSmoothingPreview();
}

function getSmoothingRange() {
    const { start, end } = routeAnchors;
    if (!start || !end) return null;
    if (start.segment !== end.segment) return { error: 'Start und Ende müssen im selben Tracksegment liegen.' };
    const points = start.segment.points;
    const startIndex = points.indexOf(start.point);
    const endIndex = points.indexOf(end.point);
    if (startIndex < 0 || endIndex < 0) return { error: 'Ein Anker ist nicht mehr aktiv. Bitte neu auswählen.' };
    if (endIndex <= startIndex) return { error: 'Der Startpunkt muss im GPX vor dem Endpunkt liegen.' };
    if (endIndex - startIndex < 2) return { error: 'Zwischen Start und Ende werden mindestens zwei Trackpunkte benötigt.' };
    return { points: points.slice(startIndex, endIndex + 1), startIndex, endIndex };
}

function getAvailableSmoothingWindows(pointCount) {
    if (!Number.isInteger(pointCount) || pointCount < 9) return [9];
    return [9, 15, 21].filter(windowSize => windowSize <= pointCount);
}

function updateSmoothingControls() {
    if (!track) {
        elements['pick-smoothing-start'].disabled = true;
        elements['pick-smoothing-end'].disabled = true;
        elements['pick-smoothing-start'].classList.remove('active');
        elements['pick-smoothing-end'].classList.remove('active');
        elements['preview-smoothing'].disabled = true;
        elements['apply-smoothing'].disabled = true;
        elements['clear-smoothing'].disabled = true;
        elements['smoothing-summary'].textContent = 'Track laden, um einen Abschnitt zu glätten.';
        return;
    }
    const range = getSmoothingRange();
    const pointCount = range?.points?.length;
    const availableWindows = getAvailableSmoothingWindows(pointCount);
    for (const option of elements['smoothing-window'].options) {
        const windowSize = Number(option.value);
        option.disabled = Boolean(pointCount) && !availableWindows.includes(windowSize);
    }
    if (range?.points && !availableWindows.includes(Number(elements['smoothing-window'].value))) {
        elements['smoothing-window'].value = '9';
    }
    elements['pick-smoothing-start'].disabled = false;
    elements['pick-smoothing-end'].disabled = false;
    elements['pick-smoothing-start'].classList.toggle('active', smoothingPickType === 'start');
    elements['pick-smoothing-end'].classList.toggle('active', smoothingPickType === 'end');
    elements['preview-smoothing'].disabled = !range || Boolean(range.error);
    elements['apply-smoothing'].disabled = !routePreview;
    elements['clear-smoothing'].disabled = !routePreview;
    const numbers = getPointNumbers();
    const startLabel = routeAnchors.start ? `Start Punkt ${numbers.get(routeAnchors.start.point)}` : 'Start offen';
    const endLabel = routeAnchors.end ? `Ende Punkt ${numbers.get(routeAnchors.end.point)}` : 'Ende offen';
    const pointCountText = pointCount ? ` · ${pointCount} Abschnittspunkte` : '';
    elements['smoothing-summary'].textContent = smoothingMessage
        || `${smoothingPickType ? `Punkt auf der Karte als ${smoothingPickType === 'start' ? 'Start' : 'Ende'} wählen · ` : ''}`
        + `${startLabel} · ${endLabel}${pointCountText}${range?.error ? ` · ${range.error}` : ''}${routePreview ? ' · Vorschau bereit' : ''}`;
}

function calculateSmoothingPreview() {
    const range = getSmoothingRange();
    if (!range || range.error) {
        smoothingMessage = range?.error || 'Bitte Start- und Endpunkt setzen.';
        updateSmoothingControls();
        return;
    }
    try {
        const availableWindows = getAvailableSmoothingWindows(range.points.length);
        const selectedWindow = Number(elements['smoothing-window'].value);
        const effectiveWindow = availableWindows.includes(selectedWindow) ? selectedWindow : 9;
        const estimates = smoothDirectedTrack(range.points, effectiveWindow);
        routePreview = estimates.map(estimate => ({
            ...estimate,
            sourceLat: estimate.point.lat,
            sourceLng: estimate.point.lng
        }));
        const moved = routePreview.slice(1, -1)
            .map(estimate => distanceMeters(estimate.point, estimate))
            .filter(distance => distance > 1);
        const maxDisplacement = Math.max(0, ...moved);
        const sourceLength = routePreview.slice(1).reduce((total, estimate, index) =>
            total + distanceMeters(routePreview[index].point, estimate.point), 0);
        const proposedLength = routePreview.slice(1).reduce((total, estimate, index) =>
            total + distanceMeters(routePreview[index], estimate), 0);
        smoothingMessage =
            `${routePreview.length - 2} Zwischenpunkte · ${moved.length} verschoben · max. ${Math.round(maxDisplacement)} m`
            + ` · Abschnitt ${formatDistance(sourceLength)} → ${formatDistance(proposedLength)} · ${effectiveWindow}-Punkt-Glättung. Nur Vorschau.`;
        updateSmoothingControls();
        renderSmoothingPreview();
    } catch (error) {
        smoothingMessage = error.message;
        routePreview = null;
        updateSmoothingControls();
        renderSmoothingPreview();
    }
}

function renderSmoothingPreview() {
    if (!smoothingLayer) return;
    smoothingLayer.clearLayers();
    if (!routePreview) {
        const pointNumbers = getPointNumbers();
        [routeAnchors.start, routeAnchors.end].forEach((anchor, index) => {
            if (!anchor) return;
            L.circleMarker([anchor.point.lat, anchor.point.lng], {
                radius: 8,
                color: '#fff',
                weight: 2,
                fillColor: index === 0 ? '#16a34a' : '#2563eb',
                fillOpacity: 1,
                interactive: false
            }).bindTooltip(`${index === 0 ? 'Start' : 'Ende'} · Rohpunkt ${pointNumbers.get(anchor.point)}`)
                .addTo(smoothingLayer);
        });
        updateSmoothingControls();
        return;
    }
    const range = getSmoothingRange();
    if (!range || range.error || routePreview.some((estimate, index) =>
        range.points[index] !== estimate.point
        || estimate.point.lat !== estimate.sourceLat
        || estimate.point.lng !== estimate.sourceLng
    )) {
        routePreview = null;
        smoothingMessage = 'Die Trackpunkte haben sich geändert. Bitte Vorschau neu berechnen.';
        updateSmoothingControls();
        return;
    }
    L.polyline(routePreview.map(point => [point.lat, point.lng]), {
        color: '#0891b2',
        weight: 5,
        opacity: 0.95,
        dashArray: '8 6',
        interactive: false
    }).addTo(smoothingLayer);
    routePreview.slice(1, -1).forEach(estimate => {
        if (distanceMeters(estimate.point, estimate) < 2) return;
        L.polyline([[estimate.sourceLat, estimate.sourceLng], [estimate.lat, estimate.lng]], {
            color: '#f97316',
            weight: 2,
            opacity: 0.65,
            dashArray: '3 3',
            interactive: false
        }).addTo(smoothingLayer);
    });
    const start = routePreview[0];
    const end = routePreview[routePreview.length - 1];
    [start, end].forEach((anchor, index) => {
        L.circleMarker([anchor.lat, anchor.lng], {
            radius: 8,
            color: '#fff',
            weight: 2,
            fillColor: index === 0 ? '#16a34a' : '#2563eb',
            fillOpacity: 1,
            interactive: false
        }).addTo(smoothingLayer);
    });
    updateSmoothingControls();
}

function applySmoothingPreview() {
    if (!routePreview) return;
    recordUndoStep();
    routePreview.slice(1, -1).forEach(estimate => movePoint(estimate.point, estimate.lat, estimate.lng));
    routePreview = null;
    smoothingMessage = 'Geglättete Linie angewendet. Rückgängig stellt die Originalpositionen wieder her.';
    renderTrack();
    setStatus(smoothingMessage);
}

function clearSmoothingSelection() {
    routeAnchors = { start: null, end: null };
    smoothingPickType = undefined;
    routePreview = null;
    smoothingMessage = 'Vorschau verworfen. Anker und Auswahl gelöscht.';
    renderSmoothingPreview();
    updateSmoothingControls();
}

async function lookupDemElevations() {
    if (!track) return;
    const requestId = ++demLookupRequest;
    const targetTrack = track;
    const points = getProfileDemSamples()
        .filter(item => !Number.isFinite(item.point.demElevation))
        .map(item => item.point);
    if (!points.length) return;
    demLookupInProgress = true;
    elements['lookup-dem'].disabled = true;
    elements['dem-summary'].textContent = `DEM-Abgleich läuft für ${points.length} ausgewählte Stichproben …`;
    try {
        const elevations = [];
        const batchSize = 100;
        const batchCount = Math.ceil(points.length / batchSize);
        for (let start = 0; start < points.length; start += batchSize) {
            const batch = points.slice(start, start + batchSize);
            const completedCount = Math.min(start + batch.length, points.length);
            const batchNumber = Math.floor(start / batchSize) + 1;
            const params = new URLSearchParams({
                latitude: batch.map(point => point.lat.toFixed(5)).join(','),
                longitude: batch.map(point => point.lng.toFixed(5)).join(',')
            });
            let response;
            for (let attempt = 0; attempt < 4; attempt++) {
                response = await fetch(`https://api.open-meteo.com/v1/elevation?${params}`, {
                    signal: AbortSignal.timeout(15000)
                });
                if (response.status !== 429 || attempt === 3) break;
                const retryAfter = response.headers.get('Retry-After');
                const retryAfterSeconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
                const retryAfterDate = retryAfter ? Date.parse(retryAfter) : NaN;
                const delay = Number.isFinite(retryAfterSeconds)
                    ? Math.max(0, retryAfterSeconds * 1000)
                    : Number.isFinite(retryAfterDate)
                        ? Math.max(0, retryAfterDate - Date.now())
                        : 1000 * (2 ** attempt);
                elements['dem-summary'].textContent =
                    `DEM-Dienst begrenzt Anfragen. Warte ${Math.ceil(delay / 1000)} s und versuche Paket ${batchNumber}/${batchCount} erneut …`;
                await new Promise(resolve => setTimeout(resolve, delay));
            }
            if (!response.ok) throw new Error(`DEM-Abfrage fehlgeschlagen (HTTP ${response.status})`);
            const data = await response.json();
            if (!Array.isArray(data.elevation)
                || data.elevation.length !== batch.length
                || !data.elevation.every(Number.isFinite)) {
                throw new Error('Der DEM-Dienst lieferte unvollständige Höhenwerte.');
            }
            elevations.push(...data.elevation);
            elements['dem-summary'].textContent = `DEM-Abgleich: ${completedCount}/${points.length} Punkte (${batchNumber}/${batchCount} Pakete) …`;
        }
        if (requestId !== demLookupRequest || targetTrack !== track) return;
        points.forEach((point, index) => { point.demElevation = elevations[index]; });
        demLookupInProgress = false;
        updateQualityReview();
        renderTrackPointMarkers();
        if (selectedPoint) updateSelectedPoint();
        setStatus(`Open-Meteo-DEM mit ${points.length} ausgewählten Stichproben verglichen. Das ist eine grobe Referenz, kein bestätigter amtlicher Datensatz.`);
    } catch (error) {
        if (requestId !== demLookupRequest || targetTrack !== track) return;
        demLookupInProgress = false;
        elements['dem-summary'].textContent = `DEM-Abgleich fehlgeschlagen: ${error.message}`;
        renderElevationProfile();
        setStatus(`DEM-Höhen konnten nicht geladen werden: ${error.message}`, true);
    }
}

function applyDemElevations() {
    const points = getMarkedDemPoints();
    if (!points.length) return;
    recordUndoStep();
    points.forEach(point => { point.elevation = point.demElevation; });
    routePreview = null;
    smoothingMessage = '';
    renderTrack();
    setStatus(`${points.length} markierte DEM-Höhen übernommen. Mit Rückgängig wiederherstellbar.`);
}

function removeAllElevations() {
    const points = track.segments.flatMap(segment => segment.points)
        .filter(point => Number.isFinite(point.elevation));
    if (!points.length) return;
    recordUndoStep();
    points.forEach(point => { point.elevation = NaN; });
    routePreview = null;
    smoothingMessage = '';
    renderTrack();
    setStatus(`Höhenwerte aus ${points.length} aktiven Punkten entfernt. Mit Rückgängig wiederherstellbar.`);
}

function updateSaveControls() {
    const canSaveFile = typeof window.showSaveFilePicker === 'function';
    const hasTargetYear = track && Boolean(getTargetYear(track.fileName));
    const canExport = Boolean(track && flattenActivePoints().length >= 2);
    elements['save-year-button'].disabled = !canExport || !canSaveFile || !hasTargetYear || saveFolderInProgress;
    elements['choose-save-folder'].disabled = !canExport || !canSaveFile || saveFolderInProgress;
    elements['save-phone-button'].disabled = !canExport;
    elements['copy-filename'].disabled = !canExport;
}

function updateCopyFilenameButton(fileName) {
    const label = fileName ? `Dateiname kopieren: ${fileName}` : 'Dateiname kopieren';
    elements['copy-filename'].title = label;
    elements['copy-filename'].setAttribute('aria-label', label);
}

function restoreRemovedPoint(point, statusMessage = 'Punkt ins Ergebnis übernommen; Undo setzt ihn wieder als Löschkandidaten.') {
    recordUndoStep();
    restorePoint(point);
    candidateDisplayMode = 'preview';
    renderTrack();
    setStatus(statusMessage);
}

function clearSelection() {
    selectionMarker?.remove();
    selectionMarker = null;
    selectedPoint = null;
    elements['selected-point'].textContent = 'Kein Punkt ausgewählt';
    elements['point-number'].textContent = '–';
    updateEditorControls();
    updatePointNavigation();
    updateSmoothingControls();
}

function updatePointNavigation() {
    const points = flattenActivePoints();
    const pointIndex = points.indexOf(selectedPoint);
    const atStart = pointIndex === 0;
    const atEnd = pointIndex >= 0 && pointIndex === points.length - 1;
    elements['first-point'].disabled = points.length === 0;
    elements['last-point'].disabled = points.length === 0;
    elements['first-point'].classList.toggle('active', atStart);
    elements['last-point'].classList.toggle('active', atEnd);
    elements['first-point'].setAttribute('aria-pressed', String(atStart));
    elements['last-point'].setAttribute('aria-pressed', String(atEnd));
    elements['previous-point'].disabled = pointIndex <= 0;
    elements['next-point'].disabled = pointIndex < 0 || pointIndex >= points.length - 1;
}

function selectPoint(point) {
    if (!point || point.removed) return;
    selectedPoint = point;
    selectionMarker?.remove();
    selectionMarker = L.marker([point.lat, point.lng], {
        draggable: isEditMode,
        icon: L.divIcon({
            className: 'selected-point-icon',
            html: '<svg class="selected-point-reticle" viewBox="0 0 34 34" aria-hidden="true"><circle cx="17" cy="17" r="13"/><path d="M17 3 20 11 17 9 14 11ZM31 17 23 20 25 17 23 14ZM17 31 14 23 17 25 20 23ZM3 17 11 14 9 17 11 20Z"/></svg>',
            iconSize: [34, 34],
            iconAnchor: [17, 17]
        }),
        zIndexOffset: 1000,
        title: isEditMode ? 'Ziehen, um den GPX-Punkt zu verschieben' : 'Ausgewählter GPX-Punkt'
    }).addTo(sharedMap.map);
    if (isEditMode) {
        selectionMarker.on('dragstart', recordUndoStep);
        selectionMarker.on('dragend', () => {
            const latlng = selectionMarker.getLatLng();
            movePoint(selectedPoint, latlng.lat, latlng.lng);
            renderTrack();
            updateSelectedPoint();
            setStatus('Punkt verschoben; die Löschkandidaten bleiben unverändert. Mindestabstand ändern, um sie neu zu berechnen.');
        });
    }
    updateSelectedPoint();
}

function updateSelectedPoint() {
    if (!selectedPoint) return;
    const pointIndex = flattenActivePoints().indexOf(selectedPoint);
    const demText = Number.isFinite(selectedPoint.demElevation)
        ? ` · DEM ${formatElevation(selectedPoint.demElevation)}${Number.isFinite(selectedPoint.elevation)
            ? ` (Δ ${Math.round(Math.abs(selectedPoint.elevation - selectedPoint.demElevation))} m)`
            : ''}`
        : '';
    elements['selected-point'].textContent =
        `${selectedPoint.lat.toFixed(6)}, ${selectedPoint.lng.toFixed(6)} · ${formatElevation(selectedPoint.elevation)}${demText}`;
    elements['point-number'].textContent = String(pointIndex + 1);
    updateEditorControls();
    updatePointNavigation();
    updateSmoothingControls();
}

function closestPoint(latlng, maximumPixels = 25) {
    const click = sharedMap.map.latLngToContainerPoint(latlng);
    let closest;
    let closestDistance = maximumPixels;
    flattenActivePoints().forEach(point => {
        const pixel = sharedMap.map.latLngToContainerPoint([point.lat, point.lng]);
        const distance = pixel.distanceTo(click);
        if (distance < closestDistance) {
            closest = point;
            closestDistance = distance;
        }
    });
    return closest;
}

function closestTrackPoint(latlng, maximumPixels = 25) {
    const click = sharedMap.map.latLngToContainerPoint(latlng);
    let closest;
    let closestDistance = maximumPixels;
    track?.segments.forEach(segment => segment.points.forEach(point => {
        const pixel = sharedMap.map.latLngToContainerPoint([point.lat, point.lng]);
        const distance = pixel.distanceTo(click);
        if (distance < closestDistance) {
            closest = point;
            closestDistance = distance;
        }
    }));
    return closest;
}

function closestRemovedPoint(latlng, maximumPixels = 25) {
    const click = sharedMap.map.latLngToContainerPoint(latlng);
    let closest;
    let closestDistance = maximumPixels;
    track?.segments.forEach(segment => segment.points.forEach(point => {
        if (!point.removed) return;
        const pixel = sharedMap.map.latLngToContainerPoint([point.lat, point.lng]);
        const distance = pixel.distanceTo(click);
        if (distance < closestDistance) {
            closest = point;
            closestDistance = distance;
        }
    }));
    return closest;
}

function closestInactiveTrack(latlng, maximumPixels = 25) {
    const click = sharedMap.map.latLngToContainerPoint(latlng);
    let closestItem;
    let closestDistance = maximumPixels;
    const distanceToSegment = (point, start, end) => {
        const dx = end.x - start.x;
        const dy = end.y - start.y;
        const lengthSquared = dx * dx + dy * dy;
        const ratio = lengthSquared
            ? Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared))
            : 0;
        return point.distanceTo(L.point(start.x + ratio * dx, start.y + ratio * dy));
    };

    inboxItems.forEach(item => {
        if (item === activeInboxItem) return;
        item.track.segments.forEach(segment => {
            const points = getActivePoints(segment).map(point =>
                sharedMap.map.latLngToContainerPoint([point.lat, point.lng]));
            if (points.length === 1) {
                const distance = points[0].distanceTo(click);
                if (distance < closestDistance) {
                    closestItem = item;
                    closestDistance = distance;
                }
                return;
            }
            for (let index = 1; index < points.length; index++) {
                const distance = distanceToSegment(click, points[index - 1], points[index]);
                if (distance < closestDistance) {
                    closestItem = item;
                    closestDistance = distance;
                }
            }
        });
    });
    return closestItem;
}

function recalculateOptimization({ recordUndo = true } = {}) {
    if (!track || isCreatedTrack) return;
    if (recordUndo) recordUndoStep();
    appliedMinimumDistance = elements['distance-input'].value;
    activeInboxItem.minimumDistance = appliedMinimumDistance;
    const removedCount = optimizeTrack(track, appliedMinimumDistance);
    hasOptimizationPreview = true;
    activeInboxItem.hasOptimizationPreview = true;
    renderTrack();
    setStatus(`${removedCount} Abstandskandidaten bei ${elements['distance-input'].value} m neu berechnet.`);
}

function setupTrack(item, { fitBounds = true } = {}) {
    window.clearTimeout(trackElevationTimer);
    trackElevationRequest++;
    activeInboxItem = item;
    undoHistory = [];
    candidateDisplayMode = 'preview';
    demLookupRequest++;
    demLookupInProgress = false;
    elevationProfileSelection = undefined;
    elevationProfileDragStart = undefined;
    profileSelectionLayer?.clearLayers();
    routeAnchors = { start: null, end: null };
    routePreview = null;
    smoothingPickType = undefined;
    smoothingMessage = '';
    isCreatedTrack = item.isCreatedTrack === true;
    isEditMode = isCreatedTrack;
    elements['track-name-field'].hidden = !isCreatedTrack;
    elements['track-name-input'].hidden = !isCreatedTrack;
    elements['track-name-input'].value = item.name || '';
    void preloadYearDirectoryHint(getTargetYear(item.fileName));
    updateSaveControls();
    const outputFileName = getOutputFileName(item.fileName);
    elements['output-filename'].value = outputFileName;
    updateCopyFilenameButton(outputFileName);
    elements['save-status'].textContent = typeof window.showSaveFilePicker === 'function'
        ? `Datei direkt speichern: ${getTargetYear(item.fileName) || 'Jahresordner nicht erkannt'} · Telefon: Draft tracks.`
        : 'Direktes Speichern wird von diesem Browser nicht unterstützt. Nutze „GPX herunterladen“.';
    track = item.track;
    originalStats = item.originalStats;
    updateEditorControls();
    const shouldCalculatePreview = !item.hasOptimizationPreview || item.minimumDistance === undefined;
    if (item.minimumDistance !== undefined) {
        elements['distance-input'].value = item.minimumDistance;
        appliedMinimumDistance = item.minimumDistance;
    } else {
        appliedMinimumDistance = elements['distance-input'].value;
    }
    hasOptimizationPreview = item.hasOptimizationPreview === true;
    renderInbox();
    if (isCreatedTrack) {
        optimizeTrack(track, 0);
        hasOptimizationPreview = true;
        item.hasOptimizationPreview = true;
    } else if (shouldCalculatePreview) recalculateOptimization({ recordUndo: false });
    clearSelection();
    renderTrack();
    renderInboxTracks();
    const activePoints = flattenActivePoints();
    if (activePoints.length) {
        if (fitBounds) {
            const bounds = L.latLngBounds(activePoints.map(point => [point.lat, point.lng]));
            sharedMap.map.fitBounds(bounds, { padding: [35, 35], maxZoom: 15 });
        }
        selectPoint(activePoints[activePoints.length - 1]);
    }
    setStatus(`Track: ${item.fileName} · ${activePoints.length} Trackpunkte`);
}

function renderInbox() {
    const select = elements['inbox-list'];
    select.replaceChildren();
    elements['remove-active-track'].disabled = !activeInboxItem;
    elements['remove-all-tracks'].disabled = inboxItems.length === 0;
    if (!inboxItems.length) {
        const option = document.createElement('option');
        option.textContent = 'Keine Tracks geladen';
        select.append(option);
        select.disabled = true;
        return;
    }
    inboxItems.forEach((item, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = item.fileName;
        select.append(option);
    });
    select.disabled = false;
    select.value = String(Math.max(0, inboxItems.indexOf(activeInboxItem)));
}

function removeActiveTrack() {
    if (!activeInboxItem) return;
    const removedFileName = activeInboxItem.fileName;
    const removedIndex = inboxItems.indexOf(activeInboxItem);
    inboxItems.splice(removedIndex, 1);
    if (inboxItems.length) {
        setupTrack(inboxItems[Math.min(removedIndex, inboxItems.length - 1)]);
        setStatus(`${removedFileName} entfernt. ${activeInboxItem.fileName} ist jetzt aktiv.`);
        return;
    }
    clearActiveTrack();
    setStatus(`${removedFileName} entfernt. Keine Tracks geladen.`);
}

function removeAllTracks() {
    if (!inboxItems.length) return;
    if (!window.confirm(`Alle ${inboxItems.length} geladenen Tracks entfernen?`)) return;
    inboxItems = [];
    clearActiveTrack();
    setStatus('Alle Tracks entfernt.');
}

function clearActiveTrack() {
    window.clearTimeout(trackElevationTimer);
    trackElevationRequest++;
    demLookupRequest++;
    demLookupInProgress = false;
    elevationProfileData = [];
    elevationProfileSelection = undefined;
    elevationProfileDragStart = undefined;
    profileSelectionLayer?.clearLayers();
    track = undefined;
    originalStats = undefined;
    activeInboxItem = undefined;
    isCreatedTrack = false;
    isEditMode = false;
    hasOptimizationPreview = false;
    undoHistory = [];
    candidateDisplayMode = 'preview';
    routeAnchors = { start: null, end: null };
    routePreview = null;
    smoothingPickType = undefined;
    smoothingMessage = '';
    for (const layer of [originalLayer, editedLayer, removedLayer, directionLayer, pointLayer, qualityLayer, smoothingLayer]) {
        layer?.remove();
    }
    originalLayer = editedLayer = removedLayer = directionLayer = pointLayer = qualityLayer = smoothingLayer = undefined;
    inboxTrackLayer?.clearLayers();
    clearSelection();
    elements['track-name-field'].hidden = true;
    elements['track-name-input'].hidden = true;
    elements['track-name-input'].value = '';
    elements['output-filename'].value = '';
    elements['save-status'].textContent = 'Speicherstatus: bereit.';
    elements['stat-distance'].textContent = '–';
    elements['stat-elevation'].textContent = '–';
    elements['stat-elevation-range'].textContent = '–';
    elements['stat-duration'].textContent = '–';
    elements['stat-start-time'].textContent = '–';
    elements['stat-end-time'].textContent = '–';
    elements['stat-points'].textContent = '–';
    elements['stat-removed'].textContent = '–';
    elements['point-counter'].textContent = '–';
    elements['optimization-summary'].textContent = 'Noch keine Vorschau berechnet.';
    elements['change-summary'].textContent = 'Track laden, um Änderungen anzuzeigen.';
    elements['download-button'].disabled = true;
    updateReviewControls();
    updateSaveControls();
    updateQualityReview();
    updateSmoothingControls();
    renderInbox();
}

function createTrackFileName(name, date = new Date()) {
    const slug = name.trim().toLocaleLowerCase('de')
        .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
        .replace(/ß/g, 'sz')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const safeSlug = slug || 'track';
    const part = value => String(value).padStart(2, '0');
    const datePart = String(date.getFullYear()) + part(date.getMonth() + 1) + part(date.getDate());
    const timePart = part(date.getHours()) + part(date.getMinutes()) + part(date.getSeconds());
    return 'track_' + datePart + '_' + timePart + '_' + safeSlug + '.gpx';
}

function startTrackCreation() {
    try {
        const name = 'Neuer Track';
        const createdAt = new Date();
        const fileName = createTrackFileName(name, createdAt);
        const xml = new DOMParser().parseFromString(
            '<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="GPX-Toolbox"><trk><name>Neuer Track</name><trkseg/></trk></gpx>',
            'application/xml'
        );
        if (xml.querySelector('parsererror')) throw new Error('Leerer GPX-Track konnte nicht erstellt werden.');
        const segmentElement = xml.getElementsByTagNameNS('*', 'trkseg')[0];
        const newTrack = {
            xml,
            segments: [{ element: segmentElement, pointTag: 'trkpt', points: [] }],
            fileName
        };
        const sourceText = new XMLSerializer().serializeToString(xml);
        const item = {
            fileName,
            size: new Blob([sourceText]).size,
            sourceText,
            track: newTrack,
            originalStats: calculateTrackStats(newTrack.segments, { includeRemoved: true }),
            name,
            createdAt,
            isCreatedTrack: true,
            hasOptimizationPreview: true
        };
        inboxItems.push(item);
        renderInbox();
        setupTrack(item);
        setStatus('Neuer Track ist im Editor. Klicke freie Kartenfläche, um am Ende Punkte anzufügen; die Karte bleibt ziehbar.');
    } catch (error) {
        console.error('Neuer GPX-Track konnte nicht erstellt werden:', error);
        setStatus('Track konnte nicht erstellt werden: ' + error.message, true);
    }
}

function renameCreatedTrack() {
    if (!isCreatedTrack || !activeInboxItem) return;
    const name = elements['track-name-input'].value.trim();
    if (!name) return;
    const fileName = createTrackFileName(name, activeInboxItem.createdAt);
    const trackElement = track.xml.getElementsByTagNameNS('*', 'trk')[0];
    let nameElement = Array.from(trackElement.children).find(child => child.localName === 'name');
    if (!nameElement) {
        nameElement = track.xml.createElementNS(trackElement.namespaceURI, 'name');
        trackElement.insertBefore(nameElement, trackElement.firstChild);
    }
    nameElement.textContent = name;
    activeInboxItem.name = name;
    activeInboxItem.fileName = fileName;
    track.fileName = activeInboxItem.fileName;
    elements['output-filename'].value = getOutputFileName(track.fileName);
    updateCopyFilenameButton(elements['output-filename'].value);
    renderInbox();
    updateSaveControls();
}

async function openFiles(files) {
    const errors = [];
    const addedItems = [];
    for (const file of files) {
        if (!/\.gpx$/i.test(file.name)) {
            errors.push(`${file.name}: keine GPX-Datei`);
            continue;
        }
        try {
            const sourceText = await file.text();
            const parsed = parseGpx(sourceText);
            parsed.fileName = file.name;
            const item = {
                fileName: file.name,
                size: file.size,
                sourceText,
                track: parsed,
                originalStats: calculateTrackStats(parsed.segments, { includeRemoved: true })
            };
            inboxItems.push(item);
            addedItems.push(item);
        } catch (error) {
            errors.push(`${file.name}: ${error.message}`);
        }
    }
    if (addedItems.length) setupTrack(addedItems[addedItems.length - 1], { fitBounds: false });
    if (addedItems.length) {
        const allPoints = addedItems.flatMap(item =>
            item.track.segments.flatMap(segment =>
                getActivePoints(segment).map(point => [point.lat, point.lng])
            )
        );
        if (allPoints.length) sharedMap.map.fitBounds(L.latLngBounds(allPoints), { padding: [35, 35], maxZoom: 15 });
    }
    if (errors.length) setStatus(errors.join(' · '), true);
}

function getOutputOptions() {
    const precision = Number(elements['precision-input'].value);
    return {
        precision: Math.max(0, Math.min(8, Number.isFinite(precision) ? precision : 5)),
        removeTime: elements['remove-time'].checked,
        removeElevation: elements['remove-elevation'].checked,
        removeMetadata: elements['remove-metadata'].checked,
        minify: elements['minify-output'].checked
    };
}

function getOutput() {
    return serializeGpx(track, getOutputOptions());
}

function downloadResult() {
    if (!track) return;
    const outputFileName = getOutputFileName(track.fileName);
    const blob = new Blob([getOutput()], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = outputFileName;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    elements['save-status'].textContent = 'GPX-Ergebnis heruntergeladen; der Track bleibt zur weiteren Bearbeitung geöffnet.';
}

function getTargetYear(fileName) {
    const fullYearMatch = fileName.match(/^track_(\d{4})\d{4}_/i);
    if (fullYearMatch) return fullYearMatch[1];
    const shortYearMatch = fileName.match(/^(\d{2})\d{2}\d{2}_/);
    return shortYearMatch ? `20${shortYearMatch[1]}` : '';
}

function getOutputFileName(fileName) {
    return fileName
        .replace(/^track_20(\d{6})_\d{6}_/i, '$1_')
        .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
        .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue')
        .replace(/ß/g, 'sz');
}

async function chooseSaveFile(requireYear) {
    if (!track || typeof window.showSaveFilePicker !== 'function' || saveFolderInProgress) return;
    const year = requireYear ? getTargetYear(track.fileName) : '';
    const startIn = year
        ? [yearDirectoryHints.get(year), yearDirectoryRoot].find(isDirectoryHandle)
        : undefined;
    const suggestedName = getOutputFileName(track.fileName);
    let pickerPromise;
    try {
        try {
            pickerPromise = window.showSaveFilePicker({
                id: requireYear && year ? `gpx-tool-year-${year}` : 'gpx-tool-custom-folder',
                suggestedName,
                ...(startIn ? { startIn } : {})
            });
        } catch (error) {
            if (error.name === 'AbortError') {
                elements['save-status'].textContent =
                    'Dateiauswahl vom Browser abgebrochen; es wurde nichts gespeichert.';
                return;
            }
            throw error;
        }
        saveFolderInProgress = true;
        updateSaveControls();
        elements['save-status'].textContent = requireYear
            ? `Speicherdialog für ${year || 'Jahresordner'} wird geöffnet. Dateiname: ${suggestedName}`
            : `Speicherdialog wird geöffnet. Dateiname: ${suggestedName}`;
        let selectedFile;
        try {
            selectedFile = await pickerPromise;
        } catch (error) {
            if (error.name === 'AbortError') {
                elements['save-status'].textContent =
                    'Dateiauswahl vom Browser abgebrochen; es wurde nichts gespeichert.';
                return;
            }
            throw error;
        }
        await saveResult(selectedFile);
    } catch (error) {
        console.error('GPX speichern fehlgeschlagen:', error);
        elements['save-status'].textContent = `Speichern fehlgeschlagen (${error.name || 'Fehler'}): ${error.message}`;
    } finally {
        saveFolderInProgress = false;
        updateSaveControls();
    }
}

async function saveToPhone() {
    if (!track) return;
    const fileName = getOutputFileName(track.fileName);
    elements['save-status'].textContent = 'GPX wird nach AlpineQuest Placemarks\\Draft tracks übertragen…';
    try {
        const response = await fetch(`http://127.0.0.1:8765/save?filename=${encodeURIComponent(fileName)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
            body: getOutput()
        });
        const result = await response.json();
        if (!response.ok || !result.saved) throw new Error(result.error || `ADB-Helfer meldet HTTP ${response.status}`);
        elements['save-status'].textContent = `Auf Telefon gespeichert: ${result.path} · Track bleibt geöffnet.`;
    } catch (error) {
        console.error('GPX-Transfer zum Telefon fehlgeschlagen:', error);
        elements['save-status'].textContent = `Telefontransfer fehlgeschlagen: ${error.message} Prüfe, ob der ADB-Helfer läuft und das Telefon per USB verbunden und freigegeben ist.`;
    }
}

async function saveResult(fileHandle) {
    if (!track) throw new Error('Es ist kein Track zum Speichern geladen.');
    if (!fileHandle) throw new Error('Es wurde keine Zieldatei ausgewählt.');
    const savedTrack = track;
    const output = getOutput();
    const outputFileName = getOutputFileName(savedTrack.fileName);
    if (!output.trim()) throw new Error('Der GPX-Export ist leer.');
    let writable;
    try {
        writable = await fileHandle.createWritable();
        await writable.write(output);
        await writable.close();
        writable = null;
        const savedFile = await fileHandle.getFile();
        if (await savedFile.text() !== output) {
            throw new Error('Die gespeicherte Datei stimmt nicht mit dem GPX-Export überein.');
        }
        if (track === savedTrack) renderTrack();
        elements['save-status'].textContent = `Gespeichert und geprüft: ${fileHandle.name} · Track bleibt geöffnet.`;
    } catch (error) {
        if (writable) {
            try {
                await writable.abort();
            } catch (abortError) {
                console.error('GPX-Ausgabedatei konnte nach Fehler nicht abgebrochen werden:', abortError);
            }
        }
        console.error('GPX speichern fehlgeschlagen:', error);
        elements['save-status'].textContent = `Speichern fehlgeschlagen (${error.name || 'Fehler'}): ${error.message}`;
    }
}

async function copyOutputFileName() {
    const fileName = elements['output-filename'].value;
    if (!fileName) return;
    try {
        let copied = false;
        if (navigator.clipboard?.writeText) {
            try {
                await navigator.clipboard.writeText(fileName);
                copied = true;
            } catch (clipboardError) {
                console.warn('Clipboard-API nicht verfügbar; verwende Kopierfallback:', clipboardError);
            }
        }
        if (!copied) {
            elements['output-filename'].focus();
            elements['output-filename'].select();
            if (typeof document.execCommand !== 'function' || !document.execCommand('copy')) {
                throw new Error('Der Browser hat das Kopieren abgelehnt.');
            }
        }
        elements['save-status'].textContent = `Dateiname kopiert: ${fileName}`;
        elements['copy-filename'].title = `Kopiert: ${fileName}`;
        window.setTimeout(() => updateCopyFilenameButton(elements['output-filename'].value), 1200);
    } catch (error) {
        console.error('Dateiname konnte nicht kopiert werden:', error);
        elements['save-status'].textContent = `Dateiname konnte nicht kopiert werden: ${error.message}`;
    }
}

function navigateSelectedPoint(direction) {
    const points = flattenActivePoints();
    const currentIndex = points.indexOf(selectedPoint);
    const nextPoint = points[currentIndex + direction];
    if (!nextPoint) return;
    selectPoint(nextPoint);
    sharedMap.map.panTo([nextPoint.lat, nextPoint.lng]);
}

function navigateToPointBoundary(boundary) {
    const points = flattenActivePoints();
    const point = boundary === 'start' ? points[0] : points[points.length - 1];
    if (point) selectPoint(point);
}

function removeSelectedPoint() {
    if (!isEditMode || !selectedPoint) return;
    const point = selectedPoint;
    const activePoints = flattenActivePoints();
    const removedIndex = activePoints.indexOf(point);
    recordUndoStep();
    point.manualRemoved = true;
    point.removed = true;
    clearSelection();
    renderTrack();
    const remainingPoints = flattenActivePoints();
    if (remainingPoints.length) selectPoint(remainingPoints[Math.min(removedIndex, remainingPoints.length - 1)]);
    setStatus('Punkt aus dem Ergebnis entfernt; die Statistik wurde aktualisiert.');
}

function insertPointAt(latlng) {
    if (!isEditMode || !track?.segments.length) return;
    const segment = track.segments.find(item => selectedPoint && item.points.includes(selectedPoint))
        || [...track.segments].reverse().find(item => item.points.some(point => !point.removed))
        || track.segments[track.segments.length - 1];
    const selectedIndex = selectedPoint && segment.points.includes(selectedPoint)
        ? segment.points.indexOf(selectedPoint)
        : segment.points.reduce((lastActiveIndex, point, index) => point.removed ? lastActiveIndex : index, -1);
    const beforePoint = selectedIndex >= 0 ? segment.points[selectedIndex] : null;
    const followingPoint = selectedIndex >= 0
        ? segment.points.slice(selectedIndex + 1).find(point => !point.removed)
        : null;
    const insertedPoint = beforePoint
        ? createInsertedPoint(latlng.lat, latlng.lng, beforePoint, followingPoint || beforePoint)
        : {
            element: null,
            lat: latlng.lat,
            lng: latlng.lng,
            originalLat: NaN,
            originalLng: NaN,
            elevation: NaN,
            time: NaN,
            removed: false,
            distanceRemoved: false,
            qualityRemoved: false,
            manualRemoved: false,
            inserted: true
        };
    recordUndoStep();
    segment.points.splice(selectedIndex + 1, 0, insertedPoint);
    renderTrack();
    selectPoint(insertedPoint);
    if (isCreatedTrack) scheduleTrackElevationLookup();
    setStatus('Neuer Punkt eingefügt; der Einfügecursor ist auf den neuen Punkt gesprungen. Die Karte bleibt ziehbar.');
}

async function copyMapCoordinates(latlng) {
    const latitude = latlng.lat.toFixed(6);
    const longitude = latlng.lng.toFixed(6);
    const coordinateText = `${latitude}\t${longitude}`;
    coordinatePinMarker?.remove();
    coordinatePinMarker = L.marker(latlng, {
        icon: L.divIcon({
            className: 'gpx-coordinate-pin-icon',
            html: '<span class="gpx-coordinate-pin"><span class="gpx-coordinate-pin-head"></span><span class="gpx-coordinate-pin-needle"></span></span>',
            iconSize: [18, 25],
            iconAnchor: [9, 24]
        }),
        zIndexOffset: 2000,
        keyboard: false,
        bubblingMouseEvents: false,
        title: `Ausgewählte Koordinate ${latitude}, ${longitude}`
    }).addTo(sharedMap.map).bindTooltip(`${latitude}, ${longitude}`, {
        permanent: true,
        direction: 'top',
        offset: [0, -20],
        className: 'gpx-coordinate-pin-label'
    });

    try {
        if (navigator.clipboard?.writeText) {
            try {
                await navigator.clipboard.writeText(coordinateText);
            } catch (clipboardError) {
                console.warn('Clipboard-API nicht verfügbar; verwende Kopierfallback:', clipboardError);
                copyTextWithFallback(coordinateText);
            }
        } else {
            copyTextWithFallback(coordinateText);
        }
        setStatus(`Koordinate ${latitude}, ${longitude} ins Clipboard kopiert.`);
    } catch (error) {
        console.error('Koordinate konnte nicht ins Clipboard kopiert werden:', error);
        setStatus(`Pin gesetzt (${latitude}, ${longitude}), aber Clipboard-Zugriff nicht verfügbar.`, true);
    }
}

function copyTextWithFallback(text) {
    const temporaryInput = document.createElement('textarea');
    temporaryInput.value = text;
    temporaryInput.style.position = 'fixed';
    temporaryInput.style.opacity = '0';
    document.body.appendChild(temporaryInput);
    temporaryInput.select();
    const copied = document.execCommand('copy');
    temporaryInput.remove();
    if (!copied) throw new Error('Clipboard copy was denied');
}

function scheduleTrackElevationLookup() {
    if (!isCreatedTrack || !track) return;
    window.clearTimeout(trackElevationTimer);
    const requestId = ++trackElevationRequest;
    const targetTrack = track;
    const missingPoints = flattenActivePoints().filter(point => !Number.isFinite(point.elevation));
    if (!missingPoints.length) return;
    trackElevationTimer = window.setTimeout(async () => {
        try {
            const elevations = [];
            for (let start = 0; start < missingPoints.length; start += 50) {
                const batch = missingPoints.slice(start, start + 50);
                const params = new URLSearchParams({
                    latitude: batch.map(point => point.lat.toFixed(5)).join(','),
                    longitude: batch.map(point => point.lng.toFixed(5)).join(',')
                });
                const response = await fetch(`https://api.open-meteo.com/v1/elevation?${params}`, {
                    signal: AbortSignal.timeout(15000)
                });
                if (!response.ok) throw new Error(`Höhenabfrage fehlgeschlagen (HTTP ${response.status})`);
                const data = await response.json();
                if (!Array.isArray(data.elevation)
                    || data.elevation.length !== batch.length
                    || !data.elevation.every(Number.isFinite)) {
                    throw new Error('Der Höhendienst lieferte unvollständige Höhenwerte');
                }
                elevations.push(...data.elevation);
            }
            if (requestId !== trackElevationRequest || targetTrack !== track) return;
            missingPoints.forEach((point, index) => { point.elevation = elevations[index]; });
            renderTrack();
        } catch (error) {
            if (requestId !== trackElevationRequest || targetTrack !== track) return;
            console.error('Track-Höhenabfrage fehlgeschlagen:', error);
            setStatus(`Höhendaten konnten nicht geladen werden: ${error.message}`, true);
        }
    }, 350);
}

function connectUi() {
    elements['open-file'].addEventListener('click', () => elements['file-input'].click());
    elements['new-track-button'].addEventListener('click', startTrackCreation);
    elements['track-name-input'].addEventListener('input', renameCreatedTrack);
    elements['hdop-iqr-multiplier'].addEventListener('input', () => {
        const multiplier = Number(elements['hdop-iqr-multiplier'].value);
        elements['hdop-iqr-multiplier-value'].textContent = multiplier.toLocaleString('de-AT', {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1
        });
        updateQualityReview();
        if (track) renderTrackPointMarkers();
    });
    elements['dem-difference-limit'].addEventListener('input', updateQualityReview);
    elements['lookup-dem'].addEventListener('click', lookupDemElevations);
    elements['apply-dem-elevations'].addEventListener('click', applyDemElevations);
    elements['remove-all-elevations'].addEventListener('click', removeAllElevations);
    elements['elevation-profile'].addEventListener('pointerdown', handleElevationProfilePointerDown);
    elements['elevation-profile'].addEventListener('pointermove', handleElevationProfilePointerMove);
    elements['elevation-profile'].addEventListener('pointerup', handleElevationProfilePointerUp);
    elements['elevation-profile'].addEventListener('pointercancel', () => {
        elevationProfileDragStart = undefined;
        delete elements['elevation-profile'].dataset.pointerMode;
        renderElevationProfileSelection(PROFILE_WIDTH - PROFILE_LEFT - PROFILE_RIGHT);
    });
    elements['elevation-profile'].addEventListener('pointerleave', () => {
        if (!elevationProfileDragStart) delete elements['elevation-profile'].dataset.pointerMode;
    });
    elements['pick-smoothing-start'].addEventListener('click', () => {
        smoothingPickType = 'start';
        smoothingMessage = '';
        updateSmoothingControls();
    });
    elements['pick-smoothing-end'].addEventListener('click', () => {
        smoothingPickType = 'end';
        smoothingMessage = '';
        updateSmoothingControls();
    });
    elements['smoothing-window'].addEventListener('change', () => {
        if (routePreview) calculateSmoothingPreview();
    });
    elements['preview-smoothing'].addEventListener('click', calculateSmoothingPreview);
    elements['apply-smoothing'].addEventListener('click', applySmoothingPreview);
    elements['clear-smoothing'].addEventListener('click', clearSmoothingSelection);
    elements['edit-mode-button'].addEventListener('click', toggleEditMode);
    elements['inbox-list'].addEventListener('change', event => {
        const item = inboxItems[Number(event.target.value)];
        if (item && item !== activeInboxItem) setupTrack(item);
    });
    elements['remove-active-track'].addEventListener('click', removeActiveTrack);
    elements['remove-all-tracks'].addEventListener('click', removeAllTracks);
    elements['file-input'].addEventListener('change', event => {
        openFiles(Array.from(event.target.files));
        event.target.value = '';
    });
    document.addEventListener('dragover', event => {
        if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
    });
    document.addEventListener('drop', event => {
        if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
        event.preventDefault();
        openFiles(Array.from(event.dataTransfer.files));
    });
    elements['distance-input'].addEventListener('change', () => {
        window.clearTimeout(optimizationTimer);
        if (elements['distance-input'].value !== appliedMinimumDistance) recalculateOptimization();
    });
    elements['distance-input'].addEventListener('input', () => {
        window.clearTimeout(optimizationTimer);
        optimizationTimer = window.setTimeout(() => {
            if (elements['distance-input'].value !== appliedMinimumDistance) recalculateOptimization();
        }, 250);
    });
    elements['remove-time'].addEventListener('change', updateSummary);
    elements['remove-elevation'].addEventListener('change', () => {
        updateSummary();
        updateQualityReview();
    });
    elements['view-preview'].addEventListener('click', () => setCandidateDisplayMode('preview'));
    elements['view-result'].addEventListener('click', () => setCandidateDisplayMode('result'));
    elements['undo-action'].addEventListener('click', undoLastStep);
    document.addEventListener('keydown', event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z'
            && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
            event.preventDefault();
            undoLastStep();
        }
    });
    elements['previous-point'].addEventListener('click', () => navigateSelectedPoint(-1));
    elements['next-point'].addEventListener('click', () => navigateSelectedPoint(1));
    elements['first-point'].addEventListener('click', () => navigateToPointBoundary('start'));
    elements['last-point'].addEventListener('click', () => navigateToPointBoundary('end'));
    elements['remove-point'].addEventListener('click', removeSelectedPoint);
    elements['download-button'].addEventListener('click', downloadResult);
    elements['copy-filename'].addEventListener('click', copyOutputFileName);
    elements['save-year-button'].addEventListener('click', () => chooseSaveFile(true));
    elements['choose-save-folder'].addEventListener('click', () => chooseSaveFile(false));
    elements['save-phone-button'].addEventListener('click', saveToPhone);
    const mapContainer = sharedMap.map.getContainer();
    window.addEventListener('keydown', event => {
        if (event.key === 'Alt') mapContainer.classList.add('alt-coordinate-pick');
    });
    window.addEventListener('keyup', event => {
        if (event.key === 'Alt') mapContainer.classList.remove('alt-coordinate-pick');
    });
    window.addEventListener('blur', () => mapContainer.classList.remove('alt-coordinate-pick'));
    sharedMap.map.on('mousemove', event => {
        if (event.originalEvent?.shiftKey) {
            mapContainer.classList.toggle('shift-track-pick-hover', Boolean(closestInactiveTrack(event.latlng)));
            mapContainer.classList.remove('point-select-hover');
            return;
        }
        mapContainer.classList.remove('shift-track-pick-hover');
        const point = closestPoint(event.latlng);
        mapContainer.classList.toggle('point-select-hover', Boolean(point && point !== selectedPoint));
    });
    sharedMap.map.on('mouseout', () => mapContainer.classList.remove('point-select-hover', 'shift-track-pick-hover'));
    mapContainer.addEventListener('mousedown', event => {
        if (!event.altKey && !event.shiftKey && !event.ctrlKey) return;
        event.stopPropagation();
        event.stopImmediatePropagation();
    }, true);
    mapContainer.addEventListener('click', event => {
        if (smoothingPickType) {
            if (event.target.closest('.leaflet-popup, .leaflet-control')) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            const latlng = sharedMap.map.mouseEventToLatLng(event);
            const point = event.target.closest('.removed-cluster-icon')
                ? closestRemovedPoint(latlng, 60)
                : closestTrackPoint(latlng);
            if (point) {
                const anchorType = smoothingPickType;
                setSmoothingAnchorPoint(point, anchorType);
                setStatus(`Rohpunkt ${getPointNumbers().get(point)} als ${anchorType === 'start' ? 'Start' : 'Ende'} gesetzt.`);
            } else {
                setStatus('Kein GPX-Punkt nahe der Klickposition. Weiter hineinzoomen und erneut wählen.', true);
            }
            return;
        }
        if (!event.altKey && !event.shiftKey && !event.ctrlKey) return;
        if (event.ctrlKey && event.target.closest('.removed-candidate-option')) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const latlng = sharedMap.map.mouseEventToLatLng(event);
        if (event.altKey) {
            copyMapCoordinates(latlng);
            return;
        }
        if (event.ctrlKey) {
            const point = closestRemovedPoint(latlng);
            if (point) restoreRemovedPointForEditing(point);
            else setStatus('Kein Löschkandidat in der Nähe. Ctrl-Klick verändert den Track nicht.');
            return;
        }
        const item = closestInactiveTrack(latlng);
        if (item) setupTrack(item, { fitBounds: false });
        else setStatus('Kein anderer Track in der Nähe der Klickposition.');
    }, true);
    sharedMap.map.on('click', event => {
        const point = closestPoint(event.latlng);
        if (!isEditMode) {
            if (point) selectPoint(point);
            return;
        }
        if (point && point !== selectedPoint) selectPoint(point);
        else insertPointAt(event.latlng);
    });
    sharedMap.map.on('moveend zoomend', renderTrackDirectionArrows);
    sharedMap.map.on('zoomend', renderRemovedPointClusters);
    sharedMap.map.on('zoomend', renderTrackPointMarkers);
}

async function initialize() {
    try {
        sharedMap = await createSharedMap({
            container: elements.map,
            providerSelect: elements['map-provider'],
            detailControl: elements['detail-mode'],
            zoomDisplay: elements['zoom-display']
        });
        sharedMap.map.createPane('profileSelectionPane');
        sharedMap.map.getPane('profileSelectionPane').style.zIndex = '640';
        sharedMap.map.getPane('profileSelectionPane').style.pointerEvents = 'none';
        profileSelectionLayer = L.layerGroup().addTo(sharedMap.map);
        sharedMap.map.createPane('inboxTracksPane');
        sharedMap.map.getPane('inboxTracksPane').style.zIndex = '390';
        sharedMap.map.getPane('inboxTracksPane').style.pointerEvents = 'none';
        inboxTrackLayer = L.layerGroup().addTo(sharedMap.map);
        sharedMap.map.setView([48.3069, 14.2858], 10);
        try {
            await loadYearDirectoryHints();
        } catch (error) {
            console.warn('Jahresordner-Startvorschläge sind nicht verfügbar:', error);
        }
        connectUi();
        if (sharedMap.configurationWarning) {
            setStatus(`MapTiler nicht verfügbar: ${sharedMap.configurationWarning}`, true);
        }
    } catch (error) {
        console.error('GPX-Toolbox konnte nicht initialisiert werden:', error);
        setStatus(`Karte konnte nicht initialisiert werden: ${error.message}`, true);
    }
}

initialize();
