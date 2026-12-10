const expect = chai.expect;

import Display from '../core/display.js';

/* eslint-disable camelcase */
describe('Display VideoFrame & ImageBitmap cleanup', function () {
    function createTestDisplay() {
        const container = document.createElement('div');
        const target = document.createElement('canvas');
        container.appendChild(target);
        const display = new Display(target);
        display.resize(64, 64);
        return display;
    }

    it('closes vid VideoFrames and bitmap rects after _pushAsyncFrame draws them', function () {
        const display = createTestDisplay();
        const drawImageSpy = sinon.spy(display, 'drawImage');

        const vidFrame = { close: sinon.spy() };
        const bitmapImg = { close: sinon.spy() };

        display._asyncFrameQueue[0] = [1, 2, [
            {
                type: 'vid',
                img: vidFrame,
                x: 0,
                y: 0,
                width: 16,
                height: 16,
                frame_id: 1,
                screenLocations: [{ screenIndex: 0, x: 0, y: 0 }],
            },
            {
                type: 'bitmap',
                img: bitmapImg,
                x: 16,
                y: 0,
                width: 16,
                height: 16,
                frame_id: 1,
                screenLocations: [{ screenIndex: 0, x: 16, y: 0 }],
            },
        ], true, 0, 0];

        display._pushAsyncFrame(true);

        expect(drawImageSpy.callCount).to.equal(2);
        expect(vidFrame.close.callCount).to.equal(1);
        expect(bitmapImg.close.callCount).to.equal(1);
    });

    it('closes unconsumed video_frame and vid rects with empty screenLocations or missing renderer', function () {
        const display = createTestDisplay();

        const emptyLocVideoFrame = { close: sinon.spy() };
        const emptyLocVidFrame = { close: sinon.spy() };

        display._asyncFrameQueue[0] = [1, 2, [
            {
                type: 'video_frame',
                frame: emptyLocVideoFrame,
                x: 0,
                y: 0,
                width: 16,
                height: 16,
                frame_id: 1,
                screenLocations: [],
            },
            {
                type: 'vid',
                img: emptyLocVidFrame,
                x: 0,
                y: 0,
                width: 16,
                height: 16,
                frame_id: 1,
                screenLocations: [],
            },
        ], true, 0, 0];

        display._pushAsyncFrame(true);

        expect(emptyLocVideoFrame.close.callCount).to.equal(1);
        expect(emptyLocVidFrame.close.callCount).to.equal(1);

        // drawVideoFrame with no renderer must still close the frame
        display._renderer = null;
        const noRendererFrame = { close: sinon.spy() };
        display.drawVideoFrame(noRendererFrame, 0, 0, 16, 16);
        expect(noRendererFrame.close.callCount).to.equal(1);
    });

    it('closes vid and bitmap rects when dropped in _asyncRenderQPush or cleared in _clearAsyncQueue', function () {
        const display = createTestDisplay();

        // Fill all slots with incomplete frames 10..10+N-1
        const slotCount = display._asyncFrameQueue.length;
        const queuedVidImg = { close: sinon.spy() };
        display._asyncRenderQPush({
            type: 'vid',
            img: queuedVidImg,
            frame_id: 10,
            screenLocations: [{ screenIndex: 0, x: 0, y: 0 }],
        });
        for (let i = 1; i < slotCount; i++) {
            display._asyncRenderQPush({
                type: 'clear',
                frame_id: 10 + i,
                screenLocations: [{ screenIndex: 0, x: 0, y: 0 }],
            });
        }

        // Late vid rect (frame_id < oldestFrameID=10) must be closed immediately
        const lateVidImg = { close: sinon.spy() };
        display._asyncRenderQPush({
            type: 'vid',
            img: lateVidImg,
            frame_id: 5,
            screenLocations: [{ screenIndex: 0, x: 0, y: 0 }],
        });
        expect(lateVidImg.close.callCount).to.equal(1);

        // Newer frame drops oldest incomplete frame (frame_id=10) and closes its vid img
        const newerBitmapImg = { close: sinon.spy() };
        display._asyncRenderQPush({
            type: 'bitmap',
            img: newerBitmapImg,
            frame_id: 10 + slotCount,
            screenLocations: [{ screenIndex: 0, x: 0, y: 0 }],
        });
        expect(queuedVidImg.close.callCount).to.equal(1);

        // _clearAsyncQueue must close remaining bitmap/vid rects
        display._clearAsyncQueue();
        expect(newerBitmapImg.close.callCount).to.equal(1);
    });
});
/* eslint-enable camelcase */
