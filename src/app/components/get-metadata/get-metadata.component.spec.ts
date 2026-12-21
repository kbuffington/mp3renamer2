import { ArtistCredit } from '@classes/musicbrainz.classes';
import { ArtistCacheService } from '@services/artist-cache.service';
import { MusicbrainzService } from '@services/musicbrainz.service';
import { GetMetadataComponent } from './get-metadata.component';

const makeCredit = (id: string, name: string) =>
    new ArtistCredit({ name, artist: { id, name } });

describe('GetMetadataComponent', () => {
    let component: GetMetadataComponent;
    let mb: jasmine.SpyObj<MusicbrainzService>;
    let cache: Map<string, any>;
    let artistCache: jasmine.SpyObj<ArtistCacheService>;

    beforeEach(() => {
        mb = jasmine.createSpyObj('MusicbrainzService', ['getArtists', 'getCountry']);
        cache = new Map();
        artistCache = jasmine.createSpyObj('ArtistCacheService', ['has', 'get', 'set']);
        artistCache.has.and.callFake(id => cache.has(id));
        artistCache.get.and.callFake(id => cache.get(id));
        artistCache.set.and.callFake(a => cache.set(a.id, a));
        component = new GetMetadataComponent(
            mb,
            null as any,
            artistCache,
            null as any,
            null as any,
            null as any,
            null as any,
            null as any,
            null as any,
        );
    });

    const setCredits = (credits: ArtistCredit[]) => {
        (component as any).releaseArtistCredits = credits;
    };

    describe('fetchArtistData()', () => {
        it('loads uncached artists, looks up area countries, and reports done', async () => {
            cache.set('a1', { id: 'a1', country: 'United Kingdom' });
            setCredits([
                makeCredit('a1', 'Cached'),
                makeCredit('a2', 'Has Country'),
                makeCredit('a3', 'Has Area'),
                makeCredit('a2', 'Has Country'), // duplicate credit
                makeCredit('va', 'Various Artists'),
            ]);
            mb.getArtists.and.resolveTo({
                artists: [
                    { id: 'a2', name: 'Has Country', country: 'US' },
                    { id: 'a3', name: 'Has Area', area: { id: 'area3' } },
                ],
            });
            mb.getCountry.and.resolveTo('Canada');

            await component.fetchArtistData();

            expect(mb.getArtists).toHaveBeenCalledOnceWith(['a2', 'a3']);
            expect(mb.getCountry).toHaveBeenCalledOnceWith('area3');
            expect(cache.get('a3').country).toBe('Canada');
            expect(component.artistStatus).toBe('done');
            expect(component.artistProgress).toEqual({ done: 3, total: 3, cached: 1 });
            expect(component.fetchingArtistCountries).toBeFalse();
        });

        it('reports done without requests when everything is cached', async () => {
            cache.set('a1', { id: 'a1' });
            setCredits([makeCredit('a1', 'Cached')]);
            await component.fetchArtistData();
            expect(mb.getArtists).not.toHaveBeenCalled();
            expect(component.artistStatus).toBe('done');
        });

        it('caches artists with neither country nor area', async () => {
            setCredits([makeCredit('a1', 'Nowhere')]);
            mb.getArtists.and.resolveTo({ artists: [{ id: 'a1', name: 'Nowhere' }] });
            await component.fetchArtistData();
            expect(cache.has('a1')).toBeTrue();
            expect(component.artistStatus).toBe('done');
        });

        it('splits large artist lists into batches of 25', async () => {
            const credits = Array.from({ length: 30 }, (_, i) => makeCredit(`a${i}`, `A${i}`));
            setCredits(credits);
            mb.getArtists.and.callFake(async ids => ({
                artists: ids.map(id => ({ id, name: id, country: 'US' })),
            }));
            await component.fetchArtistData();
            expect(mb.getArtists).toHaveBeenCalledTimes(2);
            expect(mb.getArtists.calls.argsFor(0)[0].length).toBe(25);
            expect(mb.getArtists.calls.argsFor(1)[0].length).toBe(5);
            expect(cache.size).toBe(30);
        });

        describe('failures', () => {
            it('marks every artist in a failed batch as failed', async () => {
                setCredits([makeCredit('a1', 'One'), makeCredit('a2', 'Two')]);
                mb.getArtists.and.rejectWith({ status: 503 });
                await component.fetchArtistData();
                expect(component.artistStatus).toBe('error');
                expect(component.artistFailures).toEqual(['One', 'Two']);
                expect(component.fetchingArtistCountries).toBeFalse();
            });

            it('marks only the artist whose area lookup failed, and does not cache it', async () => {
                setCredits([makeCredit('a1', 'Good'), makeCredit('a2', 'Bad Area')]);
                mb.getArtists.and.resolveTo({
                    artists: [
                        { id: 'a1', name: 'Good', country: 'US' },
                        { id: 'a2', name: 'Bad Area', area: { id: 'x' } },
                    ],
                });
                mb.getCountry.and.rejectWith({ status: 503 });
                await component.fetchArtistData();
                expect(component.artistFailures).toEqual(['Bad Area']);
                expect(cache.has('a1')).toBeTrue();
                expect(cache.has('a2')).toBeFalse();
            });

            it('retries only the failed artists on refresh', async () => {
                setCredits([makeCredit('a1', 'Good'), makeCredit('a2', 'Bad Area')]);
                mb.getArtists.and.callFake(async ids => ({
                    artists: ids.map(id =>
                        id === 'a1' ? { id, name: 'Good', country: 'US' } : { id, name: 'Bad Area', area: { id: 'x' } },
                    ),
                }));
                mb.getCountry.and.rejectWith({ status: 503 });
                await component.fetchArtistData();

                mb.getCountry.and.resolveTo('France');
                await component.fetchArtistData();

                expect(mb.getArtists.calls.mostRecent().args[0]).toEqual(['a2']);
                expect(component.artistStatus).toBe('done');
                expect(component.artistFailures).toEqual([]);
                expect(cache.get('a2').country).toBe('France');
            });
        });

        it('abandons results when a newer fetch starts', async () => {
            setCredits([makeCredit('a1', 'One')]);
            let resolveFirst: (v: any) => void;
            mb.getArtists.and.returnValue(new Promise(r => (resolveFirst = r)));
            const first = component.fetchArtistData();
            (component as any).resetArtistStatus();
            resolveFirst!({ artists: [{ id: 'a1', name: 'One', country: 'US' }] });
            await first;
            expect(cache.has('a1')).toBeFalse();
            expect(component.artistStatus).toBe('idle');
        });
    });
});
