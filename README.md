⌚ Enrico's Watch Collection

A modern, serverless Progressive Web App (PWA) designed to track and visualize a personal watch collection. The app stores its data in Firebase Firestore, so changes appear on all your devices right away.
✨ Key Features

    Custom Fields: Add your own fields, like "Water Resistance" or "Service History", from the edit form.

    Secure Editing: Anyone with the link can view, but only the signed-in owner can add, edit or delete. Deleted watches can be restored.

    Sold Watches & Archive: Mark watches as "Sold" and record the realization price. Sold watches automatically move out of the active collection into a dedicated Sold Archive view with specialized sold analytics.

    Smart Sorting: Sort the collection by Date (Newest/Oldest), Brand (A-Z), Case Size (Small/Large), or Sold Price (High/Low).

    Live Sync: Changes appear on every open device, and edits made offline sync when the connection returns.

    Watch Details: Tap a watch for a large photo, full notes and every detail. Each watch has its own link you can share.

    Private Purchase Prices: Record what you paid, or mark a watch as a gift. Only the signed-in owner sees this, along with the gain or loss on sold watches. Gifts are never counted as profit.

    Works Offline: Opens instantly, even without a connection, with the watches and photos already seen on that device.

    CSV Export: Download the whole collection from the Account menu.

    Photo Upload: Take or choose a photo on your phone, or drag, paste or choose one on a computer. Photos are shrunk before uploading, and hidden data such as location is removed.

    Google Drive Integration: Automatically converts standard Drive sharing links into high-speed thumbnails.

    Collection Analytics: Real-time stats on total pieces, favorite brands, most common movements, latest acquisitions, and total realized sold value.

    iOS Native Experience: Optimized for "Add to Home Screen" on iPhone with a custom icon and full-screen display.

## 🚀 Setup

The data lives in [Firebase Firestore](https://firebase.google.com/docs/firestore). The free Spark plan is enough, and no card is needed.

### 1. Create the Firebase project

1. Open [console.firebase.google.com](https://console.firebase.google.com) and create a project. Google Analytics is not needed.
2. **Firestore Database > Create database**: pick a location near you and start in **production mode**.
3. **Authentication > Get started > Email/Password**: enable it.
4. **Authentication > Users > Add user**: enter your email and a strong, unique password. Copy the **User UID** it shows.
5. **Firestore Database > Rules**: paste the contents of `firestore.rules`, replace `YOUR_USER_ID` with that UID, and click **Publish**.
6. **Project settings > Your apps > Web (`</>`)**: register an app (no Firebase Hosting) and copy the `firebaseConfig` values into `firebase-config.js`.

The values in `firebase-config.js` are not secret. The rules are what protect the data: anyone can view watches, only your account can change them. To make viewing private too, follow the comment in `firestore.rules`.

### 2. Publish

Push to `main` with GitHub Pages enabled (**Settings > Pages**).

📱 How to Use on iPhone

    Open your live GitHub link in Safari.

    Tap the Share icon (square with arrow).

    Scroll down and tap Add to Home Screen.

    Tap Add.

    Tip: If the icon doesn't update, delete the bookmark, clear Safari cache, and try again.

🛠 Troubleshooting

- **"This account can't edit the collection"**: the user ID in the published Firestore rules is not yours. The Account menu shows the right one.
- **Images not loading**: in Google Drive, set the file to "Anyone with the link".
- **Undo a delete**: Account menu > Recently deleted.

## 🛠 Changing the code

`styles.css` contains only the Tailwind classes used in `index.html` and `app.js`. **After changing classes in either file, rebuild it:**

```bash
npx tailwindcss@3.4.17 --minify -o styles.css
```

`sw.js` keeps a copy of the app and its photos on the device, so it opens instantly and offline. After a new version is published, the next launch still shows the old one, downloads the update and offers a **Reload** button. If you add a new file the app needs, add it to `FILES` in `sw.js`.

## 🗂 How the data is stored

Each watch is a document in the `watches` collection, with fields such as `Brand`, `Case Size` and `Purchase Date` (YYYY-MM-DD), plus any custom fields added in the app. Names starting with `_` are internal; `_deletedAt` is set when a watch is deleted.

Uploaded photos are in `photos`, as a large and a small JPEG, and the watch's `ImageURL` is then `photo:ID`. The CSV export does not include photos, so keep your originals.

Purchase prices and the gift mark are in `watchCosts`, under the same document ID as the watch. They are separate because anyone can read `watches`.

`vendor/firebase.js` is the Firebase SDK (v13.5.1), bundled so the site can be hosted as plain files. To rebuild it:

```bash
npm install firebase@13.5.1 esbuild && npx esbuild vendor/firebase-entry.js --bundle --minify --format=esm --target=es2020 --legal-comments=eof --outfile=vendor/firebase.js
```

🔧 Technology Stack

    Frontend: HTML5, Vanilla JavaScript

    Styling: Tailwind CSS (bundled)

    Backend: Firebase Firestore and Authentication

    Hosting: GitHub Pages

🤖 Credits

This application was architected and developed with the assistance of Google Gemini, acting as a technical consultant and coding partner.