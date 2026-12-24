import { Component, OnDestroy, OnInit } from '@angular/core';
import { Subscription } from 'rxjs';
import { Router } from '@angular/router';
import { ArtistCacheService } from '@services/artist-cache.service';
import { ArtistCredit, ArtistData, Release, Work } from '@classes/musicbrainz.classes';
import { MusicbrainzService } from '@services/musicbrainz.service';
import { RetryStatus, ThrottleService } from '@services/throttle.service';
import { TrackService } from '@services/track.service';
import { MetadataKey, MetadataObj, MetadataProperty } from '@classes/track.classes';
import { CacheService } from '@services/cache.service';
import { ElectronService } from '@services/electron.service';
import { TitleCaseService } from '@services/title-case.service';
import { ValuesWrittenService } from '@services/values-written.service';
import { diff_match_patch as DiffMatchPatch } from 'diff-match-patch';

export enum DiffMatchType {
    Equal = 0,
    Add = 1,
    Remove = -1,
}

export class ReleaseDisplay extends Release {
    needsArtistCol: boolean;

    constructor(json: any, metadata: MetadataObj) {
        super(json);
        const partOfSet = metadata.partOfSet;
        let needsArtistCol = false;
        metadata.trackNumber?.values.forEach((trackNumber: string, index) => {
            const pos = (
                partOfSet?.useDefault ? partOfSet.default : partOfSet!.values[index]
            ).split('/');
            const disc = parseInt(pos[0]) ? parseInt(pos[0]) : 1;
            const discTrackStr = `${disc}-${parseInt(trackNumber)}`;
            const t = this.tracks.find(track => track.discTrackStr === discTrackStr);
            if (t && t.metadataFoundIndex === -1) {
                t.metadataFoundIndex = index;
                t.metadataTitle = metadata.title?.values[index];
                if (t.metadataTitle && t.title !== t.metadataTitle) {
                    const dmp = new DiffMatchPatch();
                    const diffs = dmp.diff_main(t.metadataTitle, t.title);
                    dmp.diff_cleanupSemantic(diffs);
                    t.titleDiffs = diffs;
                }
                t.metadataArtist = metadata.artist?.values[index];
                if (t.metadataArtist && t.artistString !== t.metadataArtist) {
                    needsArtistCol = true;
                    const dmp = new DiffMatchPatch();
                    const diffs = dmp.diff_main(t.metadataArtist, t.artistString);
                    dmp.diff_cleanupSemantic(diffs);
                    t.artistDiffs = diffs;
                }
            }
        });
        this.needsArtistCol =
            needsArtistCol || this.tracks.some(t => t.artistString !== this.artistString);
    }
}

const ONE_WEEK = 7 * 24 * 60 * 60 * 1000;

export type SearchStatus = 'idle' | 'searching' | 'done' | 'empty' | 'error';
export type ArtistStatus = 'idle' | 'loading' | 'done' | 'error';

const VARIOUS_ARTISTS = ['Various Artists', 'Soundtrack'];
const ARTIST_BATCH_SIZE = 25; // MB search returns 25 results by default

@Component({
    selector: 'get-metadata',
    templateUrl: './get-metadata.component.html',
    styleUrls: ['./get-metadata.component.scss'],
    standalone: false,
})
export class GetMetadataComponent implements OnInit, OnDestroy {
    public releaseData: any;
    public releases: Release[] = [];
    public artist = '';
    public album = '';
    public date = '';
    public diffMatchType = DiffMatchType;
    public artistFailures: string[] = [];
    public artistProgress = { done: 0, total: 0, cached: 0 };
    public artistStatus: ArtistStatus = 'idle';
    public fetchingArtistCountries = false;
    public fetchingReleaseInfo = false;
    public fetchingReleases = false;
    public fuzzySearch = false;
    public releaseInfoError = '';
    public retryStatus: RetryStatus = null;
    public searchError = '';
    public searchStatus: SearchStatus = 'idle';
    public hasCovers = false;
    public hasVinylTracks = false;
    public numCovers = 0; // number of cover artists for album
    public numTracks = 0;
    public releaseGroup: string;
    public selectedRelease: ReleaseDisplay;
    public useVinylNumbering = false;

    private metadata: MetadataObj;
    private artistFetchId = 0;
    private releaseArtistCredits: ArtistCredit[] = [];
    private releaseInfoId = 0;
    private retrySubscription: Subscription;
    private searchId = 0;

    constructor(
        private mb: MusicbrainzService,
        private router: Router,
        private artistCache: ArtistCacheService,
        private throttleService: ThrottleService,
        private titleCaseService: TitleCaseService,
        private cs: CacheService,
        private electronService: ElectronService,
        private ts: TrackService,
        private valuesWrittenService: ValuesWrittenService,
    ) {}

    public copyCatalog() {
        const val = this.selectedRelease?.labelInfo?.selectedCatalog;
        if (val) {
            // Electron 44+ removed the clipboard module from the renderer
            navigator.clipboard.writeText(val).catch(err => console.error('Copy failed:', err));
        }
    }

    ngOnInit() {
        this.retrySubscription = this.throttleService.retryStatus$.subscribe(
            status => (this.retryStatus = status),
        );
        this.metadata = this.ts.getCurrentMetadata();
        this.artist = this.metadata.artist?.default ?? '';
        this.album = this.metadata.album?.default ?? '';
        this.releaseGroup = this.metadata.MUSICBRAINZ_RELEASEGROUPID?.default ?? '';
        this.numTracks = this.ts.getNumTracks();
        if (this.artist || this.album || this.releaseGroup) {
            this.requestMetadata().then(ok => {
                // only fall back to fuzzy when the exact search succeeded but found nothing
                if (ok && !this.releases.length && !this.fuzzySearch && !this.releaseGroup) {
                    this.fuzzySearch = true;
                    this.requestMetadata();
                }
            });
        }
    }

    ngOnDestroy() {
        this.retrySubscription?.unsubscribe();
    }

    /**
     * Searches MusicBrainz for releases. Resolves true if the search completed (even with
     * zero results), false if it failed or was superseded by a newer search.
     */
    public async requestMetadata(): Promise<boolean> {
        const searchId = ++this.searchId;
        this.selectedRelease = null;
        this.releaseInfoError = '';
        this.resetArtistStatus();
        this.searchError = '';
        this.searchStatus = 'searching';
        this.fetchingReleases = true;
        this.throttleService.clearQueuedRequests();
        try {
            const data = await this.mb.searchReleases(
                {
                    artist: this.artist ?? '',
                    release: this.album ?? '',
                    date: this.date ?? '',
                    releaseGroup: this.releaseGroup ?? '',
                },
                this.fuzzySearch,
            );
            if (searchId !== this.searchId) {
                return false; // a newer search has started; ignore stale results
            }
            this.releaseData = data;
            this.releases = data?.releases?.map(r => new Release(r)) ?? [];
            this.searchStatus = this.releases.length ? 'done' : 'empty';
            return true;
        } catch (error) {
            if (searchId !== this.searchId) {
                return false; // canceled because a newer search replaced it
            }
            this.releases = [];
            this.searchError = this.getErrorMessage(error);
            this.searchStatus = 'error';
            console.error('MusicBrainz search failed:', error);
            return false;
        } finally {
            if (searchId === this.searchId) {
                // set timeout so release table re-renders even if the response was cached
                setTimeout(() => (this.fetchingReleases = false));
            }
        }
    }

    public getReleaseInfo(release: Release) {
        const requestId = ++this.releaseInfoId;
        this.hasCovers = false;
        this.selectedRelease = null;
        this.releaseInfoError = '';
        this.resetArtistStatus();
        this.fetchingReleaseInfo = true;
        this.throttleService.clearQueuedRequests();
        setTimeout(() => {
            this.mb.getReleaseInfo(release.id).subscribe(
                (release: any) => {
                    if (requestId !== this.releaseInfoId) {
                        return;
                    }
                    this.fetchingReleaseInfo = false;
                    this.numCovers = 0;
                    this.selectedRelease = new ReleaseDisplay(release, this.metadata);
                    this.hasVinylTracks = this.selectedRelease.tracks.some(
                        t => t.position != t['number'],
                    );
                    this.useVinylNumbering = false;
                    console.log(this.selectedRelease);
                    const isVariousArtists = VARIOUS_ARTISTS.includes(
                        this.selectedRelease.artistString,
                    );
                    const trackCredits = isVariousArtists
                        ? this.selectedRelease.tracks.flatMap(t => t.artistCredits)
                        : [];
                    this.releaseArtistCredits = [
                        ...this.selectedRelease.artistCredits,
                        ...trackCredits,
                    ];
                    this.fetchArtistData();
                    this.selectedRelease.tracks.forEach(track => {
                        track.relations.forEach(relation => {
                            if (relation.attributes.includes('cover')) {
                                this.numCovers++;
                                this.mb
                                    .getWork(relation.work.id)
                                    .then(work => {
                                        const w = new Work(work);
                                        const rel = w.relations.find(
                                            r => r.attributes.length === 0,
                                        );
                                        if (
                                            rel?.artistString &&
                                            rel.artistString !== track.artistString
                                        ) {
                                            track.originalArtist = rel.artistString;
                                            this.hasCovers = true;
                                        }
                                        this.numCovers--;
                                    })
                                    .catch(err => err);
                            }
                        });
                    });
                },
                error => {
                    if (requestId !== this.releaseInfoId) {
                        return;
                    }
                    this.fetchingReleaseInfo = false;
                    this.releaseInfoError = this.getErrorMessage(error);
                    console.error('MusicBrainz release lookup failed:', error);
                },
            );
        }, 10);
    }

    private resetArtistStatus() {
        this.artistFetchId++; // abandons any in-flight artist fetch
        this.releaseArtistCredits = [];
        this.artistFailures = [];
        this.artistProgress = { done: 0, total: 0, cached: 0 };
        this.artistStatus = 'idle';
        this.fetchingArtistCountries = false;
    }

    /**
     * Fetches artist data (country, tags) for every artist credited on the selected release
     * that isn't already cached. Failed lookups are not cached, so calling this again (Refresh)
     * retries only the artists that failed.
     */
    public async fetchArtistData() {
        const fetchId = ++this.artistFetchId;
        const isStale = () => fetchId !== this.artistFetchId;

        const names = new Map<string, string>(); // artist id -> name
        this.releaseArtistCredits
            .filter(a => a.artist?.id && !VARIOUS_ARTISTS.includes(a.name))
            .forEach(a => names.set(a.artist!.id, a.artist!.name ?? a.name));
        const toFetch = [...names.keys()].filter(id => !this.artistCache.has(id));

        this.artistProgress = {
            done: names.size - toFetch.length,
            total: names.size,
            cached: names.size - toFetch.length,
        };
        this.artistFailures = [];
        if (!toFetch.length) {
            this.artistStatus = names.size ? 'done' : 'idle';
            return;
        }
        this.artistStatus = 'loading';
        this.fetchingArtistCountries = true;

        const failed: string[] = [];
        for (let i = 0; i < toFetch.length; i += ARTIST_BATCH_SIZE) {
            const batch = toFetch.slice(i, i + ARTIST_BATCH_SIZE);
            let artists: any[];
            try {
                artists = (await this.mb.getArtists(batch))?.artists ?? [];
            } catch (error) {
                if (isStale()) return;
                console.error('Artist lookup failed:', error);
                failed.push(...batch);
                this.artistProgress.done += batch.length;
                continue;
            }
            if (isStale()) return;
            for (const id of batch) {
                const artist = artists.find(a => a.id === id);
                if (artist) {
                    try {
                        if (!artist.country && artist.area) {
                            artist.country = await this.mb.getCountry(artist.area.id);
                        }
                        if (isStale()) return;
                        this.artistCache.set(new ArtistData(artist));
                    } catch (error) {
                        if (isStale()) return;
                        console.error(`Area lookup failed for ${artist.name}:`, error);
                        failed.push(id);
                    }
                } else {
                    console.warn(`Artist ${names.get(id)} (${id}) not returned by search`);
                }
                this.artistProgress.done++;
            }
        }

        this.artistFailures = failed.map(id => names.get(id) ?? id);
        this.artistStatus = failed.length ? 'error' : 'done';
        this.fetchingArtistCountries = false;
    }

    /** Tooltip listing each credited artist and the country found for them. */
    public get artistSummary(): string {
        const seen = new Set<string>();
        return this.releaseArtistCredits
            .filter(a => a.artist?.id && !VARIOUS_ARTISTS.includes(a.name))
            .filter(a => !seen.has(a.artist!.id) && seen.add(a.artist!.id))
            .map(a => {
                const data = this.artistCache.get(a.artist!.id);
                return `${a.artist!.name ?? a.name}: ${data ? data.country || 'no country' : 'not loaded'}`;
            })
            .join('\n');
    }

    private getErrorMessage(error: any): string {
        if (error?.name === 'TimeoutError') {
            return 'MusicBrainz did not respond in time.';
        }
        if (error === 'Canceled') {
            return 'The request was canceled.';
        }
        switch (error?.status) {
            case 0:
                return 'Could not reach MusicBrainz. Check your network connection.';
            case 400:
                return 'MusicBrainz rejected the query (400). Try simplifying the search terms.';
            case 503:
                return `${error.error?.error ?? 'MusicBrainz is busy.'} (503, gave up after retrying)`;
        }
        if (error?.status) {
            return `MusicBrainz returned ${error.status} ${error.statusText ?? ''}`.trim();
        }
        return error?.message ?? String(error ?? 'Unknown error');
    }

    private setMetadataVal(metadata: MetadataObj, key: MetadataKey, val: string) {
        metadata[key]!.defaultChanged = true;
        metadata[key]!.default = val;
    }

    private setNewDefault(metadata: MetadataObj, key: MetadataKey) {
        const firstVal = metadata[key]!.values.find(val => val) ?? '';
        this.setMetadataVal(metadata, key, firstVal);
        this.setDifferentFlag(metadata[key]!);
    }

    private setDifferentFlag(metaProp: MetadataProperty) {
        const firstVal = metaProp.values[0] ?? undefined;
        metaProp.different = metaProp.values.some(v => v !== firstVal);
        metaProp.useDefault = !metaProp.different;
    }

    public apply(release: ReleaseDisplay) {
        const metadata = this.ts.getCurrentMetadata();
        this.setMetadataVal(metadata, 'artist', release.artistString);
        this.setMetadataVal(metadata, 'album', release.title);
        this.setMetadataVal(metadata, 'date', release.date);
        this.setMetadataVal(metadata, 'CATALOGNUMBER', release.labelInfo?.selectedCatalog ?? '');
        this.setMetadataVal(metadata, 'EDITION', release.disambiguation);
        this.setMetadataVal(metadata, 'LABEL', release.labelInfo?.allLabels ?? '');
        this.setMetadataVal(metadata, 'RELEASECOUNTRY', release.country);
        this.setMetadataVal(metadata, 'RELEASETYPE', release.releaseGroup.primaryType);
        this.setMetadataVal(metadata, 'MUSICBRAINZ_RELEASEGROUPID', release.releaseGroup.id);
        this.setMetadataVal(metadata, 'MUSICBRAINZ_ARTISTID', release.artistCredits[0].artist.id);
        this.setMetadataVal(
            metadata,
            'MUSICBRAINZ_LABELID',
            release.labelInfo?.labelIds.join('; ') ?? '',
        );
        if (
            new Date(release.date).getTime() -
                new Date(release.releaseGroup.firstReleaseDate).getTime() >
            ONE_WEEK
        ) {
            this.setMetadataVal(
                metadata,
                'originalReleaseDate',
                release.releaseGroup.firstReleaseDate,
            );
        } else {
            this.setMetadataVal(metadata, 'originalReleaseDate', '');
        }

        const needsAlbumArtist = release.tracks.some(
            track => track.artistString !== release.artistString,
        );
        release.tracks.forEach((track: any) => {
            if (track.metadataFoundIndex >= 0) {
                metadata.title!.values[track.metadataFoundIndex] = track.title;
                metadata.artist!.values[track.metadataFoundIndex] = track.artistString;
                metadata.partOfSet!.values[track.metadataFoundIndex] = track.discSet;
                metadata.DISCSUBTITLE!.values[track.metadataFoundIndex] =
                    release.media[track.discNumber - 1].title ?? '';
                metadata.ARTISTFILTER!.values[track.metadataFoundIndex] = track.artistFilter;
                if (metadata.MUSICBRAINZ_TRACKID && track.recordingId) {
                    metadata.MUSICBRAINZ_TRACKID.values[track.metadataFoundIndex] = track.recordingId;
                }
                if (track.originalArtist) {
                    metadata.originalArtist!.values[track.metadataFoundIndex] =
                        track.originalArtist;
                }
                if (needsAlbumArtist) {
                    let countries: string[] = [];
                    track.artistIDs.forEach((artistId: string) => {
                        if (this.artistCache.has(artistId)) {
                            const country = this.artistCache.get(artistId)?.country;
                            if (country) {
                                countries.push(country);
                            }
                        }
                    });
                    countries = [...new Set(countries)];
                    metadata.ARTISTCOUNTRY!.values[track.metadataFoundIndex] = countries.join('; ');
                }
            }
        });
        this.setDifferentFlag(metadata.artist!);
        // these properties were changed in forEach, so find and set new default
        this.setNewDefault(metadata, 'originalArtist');
        this.setNewDefault(metadata, 'partOfSet');
        this.setNewDefault(metadata, 'DISCSUBTITLE');
        this.setNewDefault(metadata, 'ARTISTFILTER');
        if (metadata.MUSICBRAINZ_TRACKID) {
            this.setNewDefault(metadata, 'MUSICBRAINZ_TRACKID');
        }
        if (needsAlbumArtist) {
            this.setNewDefault(metadata, 'ARTISTCOUNTRY');
        } else {
            const releaseCountries = [
                ...new Set(
                    release.artistCredits
                        .map(ac => this.artistCache.get(ac.artist!.id)?.country)
                        .filter(c => c),
                ),
            ];
            if (releaseCountries.length) {
                this.setMetadataVal(metadata, 'ARTISTCOUNTRY', releaseCountries.join('; '));
            }
            metadata.ARTISTCOUNTRY!.different = false;
            metadata.ARTISTCOUNTRY!.useDefault = true;
        }

        // album artist
        this.setMetadataVal(
            metadata,
            'performerInfo',
            needsAlbumArtist ? release.artistString : '',
        );

        // artist sort order
        this.setMetadataVal(
            metadata,
            'artistSortOrder',
            release.artistSortString !== release.artistString ? release.artistSortString : '',
        );

        if (this.useVinylNumbering) {
            this.applyVinylNumbering(metadata, release);
        }

        this.ts.setMetadata(metadata);
        this.valuesWrittenService.markDirty();
        this.router.navigate(['/']);
    }

    private applyVinylNumbering(metadata: MetadataObj, release: ReleaseDisplay) {
        release.tracks.forEach(track => {
            if (track.metadataFoundIndex >= 0) {
                const number = String(track['number'] ?? '');
                const sideMatch = number.match(/^([A-Za-z]+)/);
                const numMatch = number.match(/(\d+)$/);
                metadata['VINYL SIDE']!.values[track.metadataFoundIndex] = sideMatch
                    ? sideMatch[1]
                    : '';
                metadata['VINYL TRACKNUMBER']!.values[track.metadataFoundIndex] = numMatch
                    ? numMatch[1]
                    : '';
            }
        });
        this.setNewDefault(metadata, 'VINYL SIDE');
        this.setNewDefault(metadata, 'VINYL TRACKNUMBER');
    }

    public guessCase(prop: string) {
        this.selectedRelease[prop] = this.titleCaseService.titleCaseString(
            this.selectedRelease[prop],
        );
    }

    public copyOriginalReleaseToDate() {
        this.selectedRelease.date = this.selectedRelease.releaseGroup.firstReleaseDate;
    }

    public clearCache() {
        this.cs.clearAll();
        this.requestMetadata();
    }
}
