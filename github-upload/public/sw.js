// Shows the daily study reminder. It caches nothing, so updates to the app arrive as before.
self.addEventListener('push', e => {
  e.waitUntil(self.registration.showNotification('ได้เวลาฝึกภาษาแล้ว · Time to practise', {
    body: 'ฝึกสัก 5 นาที วันต่อเนื่องจะได้ไม่ขาด\nFive minutes keeps your streak going.',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: 'study-reminder'
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then(list => (list.length ? list[0].focus() : clients.openWindow('./'))));
});
