const GPX_NAMESPACE = 'http://www.topografix.com/GPX/1/1';

export function parseGpx(text) {
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    if (xml.querySelector('parsererror')) throw new Error('Die GPX-Datei enthält ungültiges XML.');

    const segmentElements = Array.from(xml.getElementsByTagNameNS('*', 'trkseg'));
    let segments = segmentElements.map(element => ({
        element,
        pointTag: 'trkpt',
        points: Array.from(element.children)
            .filter(child => child.localName === 'trkpt')
            .map(parsePoint)
    }));
    if (!segments.length) {
        const routes = Array.from(xml.getElementsByTagNameNS('*', 'rte'));
        segments = routes.map(element => ({
            element,
            pointTag: 'rtept',
            points: Array.from(element.children)
                .filter(child => child.localName === 'rtept')
                .map(parsePoint)
        }));
    }
    if (!segments.some(segment => segment.points.length)) throw new Error('Die Datei enthält keine Track- oder Routenpunkte.');
    if (segments.some(segment => segment.points.some(point =>
        !Number.isFinite(point.lat) || !Number.isFinite(point.lng)
        || Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180
    ))) {
        throw new Error('Die Datei enthält ungültige Trackkoordinaten.');
    }
    return { xml, segments, fileName: '' };
}

function parsePoint(element) {
    const elevation = Array.from(element.children).find(child => child.localName === 'ele')?.textContent;
    const hdop = Array.from(element.children).find(child => child.localName === 'hdop')?.textContent;
    return {
        element,
        lat: Number(element.getAttribute('lat')),
        lng: Number(element.getAttribute('lon')),
        originalLat: Number(element.getAttribute('lat')),
        originalLng: Number(element.getAttribute('lon')),
        elevation: elevation === undefined ? NaN : Number(elevation),
        hdop: hdop === undefined || !hdop.trim() ? NaN : Number(hdop),
        time: Date.parse(Array.from(element.children).find(child => child.localName === 'time')?.textContent || ''),
        removed: false,
        distanceRemoved: false,
        qualityRemoved: false,
        manualRemoved: false,
        inserted: false
    };
}

export function optimizeTrack(track, minimumDistanceMeters) {
    const minimumDistance = Math.max(0, Number(minimumDistanceMeters) || 0);
    let removedCount = 0;
    track.segments.forEach(segment => {
        let lastKept = null;
        segment.points.forEach((point, index) => {
            const keep = index === 0 || !lastKept
                || distanceMeters(lastKept, point) >= minimumDistance;
            point.distanceRemoved = !keep;
            point.removed = point.distanceRemoved || point.qualityRemoved || point.manualRemoved;
            if (keep) lastKept = point;
            else removedCount++;
        });
    });
    return removedCount;
}

export function restorePoint(point) {
    point.removed = false;
    point.distanceRemoved = false;
    point.qualityRemoved = false;
    point.manualRemoved = false;
}

export function smoothDirectedTrack(points, windowSize = 15) {
    if (!Array.isArray(points) || points.length < 3) {
        throw new Error('Für die Glättung werden mindestens drei Trackpunkte benötigt.');
    }
    if (!Number.isInteger(windowSize) || windowSize < 3 || windowSize % 2 === 0) {
        throw new Error('Das Glättungsfenster muss eine ungerade Zahl ab 3 sein.');
    }

    const start = points[0];
    const end = points[points.length - 1];
    const metersPerLongitude = 111320 * Math.cos(start.lat * Math.PI / 180);
    const localPoints = points.map(point => ({
        x: (point.lng - start.lng) * metersPerLongitude,
        y: (point.lat - start.lat) * 111320
    }));
    const endPosition = localPoints[localPoints.length - 1];
    const length = Math.hypot(endPosition.x, endPosition.y);
    if (length < 1) throw new Error('Start- und Endpunkt liegen zu nahe beieinander.');

    const directionX = endPosition.x / length;
    const directionY = endPosition.y / length;
    const along = localPoints.map(point => point.x * directionX + point.y * directionY);
    const across = localPoints.map(point => -point.x * directionY + point.y * directionX);
    const forwardProgress = isotonicRegression(along.map(value => Math.max(0, Math.min(length, value))));
    forwardProgress[0] = 0;
    forwardProgress[forwardProgress.length - 1] = length;

    const halfWindow = Math.floor(windowSize / 2);
    const medianAcross = across.map((_, index) =>
        median(across.slice(Math.max(0, index - halfWindow), Math.min(across.length, index + halfWindow + 1)))
    );
    const smoothedAcross = medianAcross.map((_, index) => {
        const from = Math.max(0, index - 1);
        const to = Math.min(medianAcross.length, index + 2);
        return medianAcross.slice(from, to).reduce((sum, value) => sum + value, 0) / (to - from);
    });
    smoothedAcross[0] = 0;
    smoothedAcross[smoothedAcross.length - 1] = 0;

    return points.map((point, index) => {
        const x = forwardProgress[index] * directionX - smoothedAcross[index] * directionY;
        const y = forwardProgress[index] * directionY + smoothedAcross[index] * directionX;
        return {
            point,
            lat: start.lat + y / 111320,
            lng: start.lng + x / metersPerLongitude
        };
    });
}

function isotonicRegression(values) {
    const blocks = [];
    values.forEach((value, index) => {
        blocks.push({ start: index, end: index, sum: value, count: 1 });
        while (blocks.length > 1) {
            const last = blocks[blocks.length - 1];
            const previous = blocks[blocks.length - 2];
            if (previous.sum / previous.count <= last.sum / last.count) break;
            blocks.splice(-2, 2, {
                start: previous.start,
                end: last.end,
                sum: previous.sum + last.sum,
                count: previous.count + last.count
            });
        }
    });
    const result = [];
    blocks.forEach(block => {
        for (let index = block.start; index <= block.end; index++) {
            result[index] = block.sum / block.count;
        }
    });
    return result;
}

function median(values) {
    const sorted = values.slice().sort((first, second) => first - second);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function movePoint(point, lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw new Error('Ungültige Koordinaten.');
    }
    point.lat = lat;
    point.lng = lng;
}

export function createInsertedPoint(lat, lng, beforePoint, afterPoint) {
    const fraction = Math.max(0, Math.min(1,
        distanceMeters(beforePoint, { lat, lng })
        / Math.max(1, distanceMeters(beforePoint, afterPoint))
    ));
    const elevation = Number.isFinite(beforePoint.elevation) && Number.isFinite(afterPoint.elevation)
        ? beforePoint.elevation + (afterPoint.elevation - beforePoint.elevation) * fraction
        : NaN;
    const time = Number.isFinite(beforePoint.time) && Number.isFinite(afterPoint.time)
        ? beforePoint.time + (afterPoint.time - beforePoint.time) * fraction
        : NaN;
    return {
        element: null,
        lat,
        lng,
        originalLat: NaN,
        originalLng: NaN,
        elevation,
        time,
        removed: false,
        distanceRemoved: false,
        qualityRemoved: false,
        manualRemoved: false,
        inserted: true
    };
}

export function calculateTrackStats(segments, {
    includeRemoved = false,
    includeElevation = true,
    includeTime = true
} = {}) {
    let distance = 0;
    let ascent = 0;
    let descent = 0;
    let duration = 0;
    let pointCount = 0;
    let hasElevation = false;
    let hasTime = false;
    let previousElevation;
    segments.forEach(segment => {
        let previousPoint;
        previousElevation = undefined;
        segment.points.forEach(point => {
            if (point.removed && !includeRemoved) return;
            pointCount++;
            if (previousPoint) distance += distanceMeters(previousPoint, point);
            if (includeTime && Number.isFinite(point.time)) hasTime = true;
            if (includeTime && previousPoint && Number.isFinite(previousPoint.time) && Number.isFinite(point.time)) {
                const elapsed = point.time - previousPoint.time;
                if (elapsed > 0) duration += elapsed;
            }
            if (includeElevation && Number.isFinite(point.elevation)) {
                hasElevation = true;
                if (Number.isFinite(previousElevation)) {
                    const change = point.elevation - previousElevation;
                    if (change > 0) ascent += change;
                    else descent -= change;
                }
                previousElevation = point.elevation;
            }
            previousPoint = point;
        });
    });
    return { distance, ascent, descent, duration, pointCount, hasElevation, hasTime };
}

export function serializeGpx(track, {
    precision = 5,
    removeTime = false,
    removeElevation = false,
    removeMetadata = false,
    minify = false
} = {}) {
    const output = track.xml.cloneNode(true);
    if (removeMetadata) {
        Array.from(output.getElementsByTagNameNS('*', 'metadata')).forEach(element => element.remove());
    }

    const sourceSegments = track.segments;
    const outputSegments = Array.from(output.getElementsByTagNameNS('*', 'trkseg'));
    const outputRoutes = Array.from(output.getElementsByTagNameNS('*', 'rte'));
    const destinationSegments = outputSegments.length ? outputSegments : outputRoutes;
    sourceSegments.forEach((segment, segmentIndex) => {
        const target = destinationSegments[segmentIndex];
        if (!target) return;
        const targetPoints = Array.from(target.children).filter(child => child.localName === segment.pointTag);
        let targetIndex = 0;
        segment.points.forEach(point => {
            if (point.inserted) {
                if (point.removed) return;
                const element = output.createElementNS(target.namespaceURI || GPX_NAMESPACE, segment.pointTag);
                element.setAttribute('lat', point.lat.toFixed(precision));
                element.setAttribute('lon', point.lng.toFixed(precision));
                if (!removeElevation && Number.isFinite(point.elevation)) {
                    const elevation = output.createElementNS(target.namespaceURI || GPX_NAMESPACE, 'ele');
                    elevation.textContent = String(Math.round(point.elevation));
                    element.append(elevation);
                }
                if (!removeTime && Number.isFinite(point.time)) {
                    const time = output.createElementNS(target.namespaceURI || GPX_NAMESPACE, 'time');
                    time.textContent = new Date(point.time).toISOString();
                    element.append(time);
                }
                target.insertBefore(element, targetPoints[targetIndex] || null);
                return;
            }
            if (point.removed) {
                targetPoints[targetIndex]?.remove();
                targetIndex++;
                return;
            }
            const element = targetPoints[targetIndex++];
            if (!element) return;
            element.setAttribute('lat', point.lat.toFixed(precision));
            element.setAttribute('lon', point.lng.toFixed(precision));
            if (removeTime) {
                Array.from(element.children).filter(child => child.localName === 'time').forEach(child => child.remove());
            }
            if (removeElevation || !Number.isFinite(point.elevation)) {
                Array.from(element.children).filter(child => child.localName === 'ele').forEach(child => child.remove());
            } else if (Number.isFinite(point.elevation)) {
                let elevationElement = Array.from(element.children).find(child => child.localName === 'ele');
                if (!elevationElement) {
                    elevationElement = output.createElementNS(GPX_NAMESPACE, 'ele');
                    element.insertBefore(elevationElement, element.firstChild);
                }
                elevationElement.textContent = String(Math.round(point.elevation));
            }
        });
        if (!segment.points.some(point => !point.removed)) target.remove();
    });

    let result = new XMLSerializer().serializeToString(output);
    if (!/^\s*<\?xml/i.test(result)) result = `<?xml version="1.0" encoding="UTF-8"?>\n${result}`;
    return minify ? result.replace(/>\s+</g, '><').trim() : result;
}

export function distanceMeters(first, second) {
    const radians = Math.PI / 180;
    const lat1 = first.lat * radians;
    const lat2 = second.lat * radians;
    const deltaLat = (second.lat - first.lat) * radians;
    const deltaLng = (second.lng - first.lng) * radians;
    const a = Math.sin(deltaLat / 2) ** 2
        + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatDistance(distance) {
    return distance >= 1000 ? `${(distance / 1000).toFixed(2)} km` : `${Math.round(distance)} m`;
}
