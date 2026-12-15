/*
 * BR-06 连接路径判定单测：6 组边界（relay / 局域网 / CGNAT / 高延迟 / srflx）。
 */
const assert = require('assert');
const { classifyPath } = require('../client/scripts/rtc-stats.js');

const cases = [
    ['relay 优先', { candidateType: 'relay', address: 'x' }, { candidateType: 'host', address: '192.168.1.2' }, 5, 'relay'],
    ['host + .local', { candidateType: 'host', address: 'abc.local' }, { candidateType: 'host', address: 'def.local' }, 3, 'lan'],
    ['同网私网 3ms', { candidateType: 'host', address: '192.168.1.2' }, { candidateType: 'host', address: '192.168.1.3' }, 3, 'lan'],
    ['CGNAT 55ms', { candidateType: 'host', address: '100.64.1.2' }, { candidateType: 'host', address: '100.64.1.3' }, 55, 'wan'],
    ['10.x 高延迟', { candidateType: 'host', address: '10.1.2.3' }, { candidateType: 'host', address: '10.1.2.4' }, 55, 'wan'],
    ['host+srflx', { candidateType: 'host', address: '192.168.1.2' }, { candidateType: 'srflx', address: '1.2.3.4' }, 5, 'wan'],
];

let passed = 0;
for (const [name, local, remote, rtt, want] of cases) {
    const got = classifyPath(local, remote, rtt).mode;
    assert.strictEqual(got, want, name + ' 期望 ' + want + '，实际 ' + got);
    passed++;
}
console.log(JSON.stringify({ case: 'BR-06 路径判定', pass: true, cases: passed }, null, 2));
