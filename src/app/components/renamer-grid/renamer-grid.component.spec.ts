import { ComponentFixture, TestBed, waitForAsync } from '@angular/core/testing';
import { ClarityModule } from '@clr/angular';

import { MetadataProperty } from '@classes/track.classes';
import { RenamerGridComponent } from './renamer-grid.component';

function makeProp(values: string[]): MetadataProperty {
    const p = new MetadataProperty();
    p.values = [...values];
    p.origValues = [...values];
    return p;
}

describe('RenamerGridComponent', () => {
    let component: RenamerGridComponent;
    let fixture: ComponentFixture<RenamerGridComponent>;

    beforeEach(waitForAsync(() => {
        TestBed.configureTestingModule({
            imports: [ClarityModule],
            declarations: [RenamerGridComponent],
        }).compileComponents();
    }));

    beforeEach(() => {
        fixture = TestBed.createComponent(RenamerGridComponent);
        component = fixture.componentInstance;
        fixture.detectChanges();
    });

    it('should be created', () => {
        expect(component).toBeTruthy();
    });

    describe('updateMetadata()', () => {
        let grid: RenamerGridComponent;
        let ts: jasmine.SpyObj<any>;
        let valuesWritten: jasmine.SpyObj<any>;

        beforeEach(() => {
            ts = jasmine.createSpyObj('TrackService', ['setMetadata']);
            valuesWritten = jasmine.createSpyObj('ValuesWrittenService', ['markDirty']);
            grid = new RenamerGridComponent(null as any, ts, valuesWritten, null as any);
            grid.tracks = [{}, {}];
            grid.metadata = {
                artist: makeProp(['A', 'A']),
                title: makeProp(['One', 'Two']),
                trackNumber: makeProp(['01', '02']),
            };
        });

        // what the template does: start editing, editable-cell writes the value, then emits
        const editCell = (index: number, col: number, prop: string, newValue: string) => {
            grid.startEditing(index, col);
            grid.metadata[prop].values[index] = newValue;
            grid.updateMetadata(index, prop as any);
        };

        it('marks tags dirty when a title, artist or track number changes', () => {
            editCell(0, 2, 'title', 'One!');
            editCell(1, 1, 'artist', 'B');
            editCell(1, 3, 'trackNumber', '05');
            expect(valuesWritten.markDirty).toHaveBeenCalledTimes(3);
            expect(ts.setMetadata).toHaveBeenCalledTimes(3);
        });

        it('does not mark dirty when editing ends without a change (Enter or Escape)', () => {
            editCell(0, 2, 'title', 'One');
            grid.updateMetadata(0, 'title'); // editable-cell's second emit when editing ends
            expect(valuesWritten.markDirty).not.toHaveBeenCalled();
        });

        it('marks dirty once for a change even though editable-cell emits twice', () => {
            editCell(0, 2, 'title', 'One!');
            grid.updateMetadata(0, 'title');
            expect(valuesWritten.markDirty).toHaveBeenCalledTimes(1);
        });

        it('updates the title guess baseline', () => {
            editCell(0, 2, 'title', 'One!');
            expect(grid.metadata.title!.origValues[0]).toBe('One!');
        });

        it('does not track the filename column as a tag', () => {
            grid.startEditing(0, 0);
            expect((grid as any).editStartValues.size).toBe(0);
        });

        it('compares each cell against its own starting value when clicking cell to cell', () => {
            // edit title 0, then click title 1 before title 0's valueChange arrives
            grid.startEditing(0, 2);
            grid.metadata.title!.values[0] = 'One!';
            grid.startEditing(1, 2);
            grid.updateMetadata(0, 'title'); // title 0 changed
            expect(valuesWritten.markDirty).toHaveBeenCalledTimes(1);
            grid.updateMetadata(1, 'title'); // title 1 unchanged
            expect(valuesWritten.markDirty).toHaveBeenCalledTimes(1);
        });
    });
});
