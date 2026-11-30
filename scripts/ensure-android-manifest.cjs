const fs = require('fs');
const path = require('path');

const manifestPath = path.resolve(__dirname, '../android/app/src/main/AndroidManifest.xml');

if (!fs.existsSync(manifestPath)) {
  console.log('[ensure-manifest] android manifest not found at', manifestPath);
  process.exit(0);
}

let content = fs.readFileSync(manifestPath, 'utf-8');

const requiredPermissions = [
  'android.permission.INTERNET',
  'android.permission.WAKE_LOCK',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.REQUEST_INSTALL_PACKAGES'
];

let modified = false;

requiredPermissions.forEach((perm) => {
  if (!content.includes(perm)) {
    const permTag = `    <uses-permission android:name="${perm}" />\n`;
    content = content.replace('</manifest>', `${permTag}</manifest>`);
    modified = true;
    console.log(`[ensure-manifest] Added missing permission: ${perm}`);
  }
});

const widgetProviderBlock = `        <receiver
            android:name="com.jtecmusic.app.widget.JtecMusicWidgetProvider"
            android:exported="true"
            android:label="@string/app_name">
            <intent-filter>
                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
            </intent-filter>
            <meta-data
                android:name="android.appwidget.provider"
                android:resource="@xml/jtec_music_widget_info" />
        </receiver>\n`;

const actionReceiverBlock = `        <receiver
            android:name="com.jtecmusic.app.widget.JtecWidgetActionReceiver"
            android:exported="false" />\n`;

const mediaButtonReceiverBlock = `        <receiver
            android:name="androidx.media3.session.MediaButtonReceiver"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MEDIA_BUTTON" />
            </intent-filter>
        </receiver>\n`;

const mediaServiceBlock = `        <service
            android:name="com.jtecmusic.app.audio.JtecMediaService"
            android:exported="true"
            android:foregroundServiceType="mediaPlayback">
            <intent-filter>
                <action android:name="androidx.media3.session.MediaSessionService" />
                <action android:name="android.media.browse.MediaBrowserService" />
                <action android:name="android.intent.action.MEDIA_BUTTON" />
            </intent-filter>
        </service>\n`;

if (!content.includes('com.jtecmusic.app.widget.JtecMusicWidgetProvider')) {
  content = content.replace('</application>', `${widgetProviderBlock}</application>`);
  modified = true;
  console.log('[ensure-manifest] Added JtecMusicWidgetProvider receiver');
}

if (!content.includes('com.jtecmusic.app.widget.JtecWidgetActionReceiver')) {
  content = content.replace('</application>', `${actionReceiverBlock}</application>`);
  modified = true;
  console.log('[ensure-manifest] Added JtecWidgetActionReceiver receiver');
}

if (!content.includes('androidx.media3.session.MediaButtonReceiver')) {
  content = content.replace('</application>', `${mediaButtonReceiverBlock}</application>`);
  modified = true;
  console.log('[ensure-manifest] Added Media3 MediaButtonReceiver');
}

if (!content.includes('com.jtecmusic.app.audio.JtecMediaService')) {
  content = content.replace('</application>', `${mediaServiceBlock}</application>`);
  modified = true;
  console.log('[ensure-manifest] Added JtecMediaService foreground service');
} else if (!content.includes('android.intent.action.MEDIA_BUTTON')) {
  content = content.replace(
    '<action android:name="androidx.media3.session.MediaSessionService" />',
    '<action android:name="androidx.media3.session.MediaSessionService" />\n                <action android:name="android.intent.action.MEDIA_BUTTON" />'
  );
  modified = true;
  console.log('[ensure-manifest] Added MEDIA_BUTTON intent action to JtecMediaService');
}

if (modified) {
  fs.writeFileSync(manifestPath, content, 'utf-8');
  console.log('[ensure-manifest] Manifest updated successfully.');
} else {
  console.log('[ensure-manifest] AndroidManifest.xml already has all required entries.');
}
