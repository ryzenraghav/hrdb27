# What I learned building HRDB

## Step 1 — Project setup
- `npm create vite` makes a React project. `npm run dev` runs it at http://localhost:5173 and reloads when I save.
- **Component** = a function that returns UI. **Props** = its inputs.
- **Tailwind** = style with class names (`bg-brand-600 rounded-lg`). Colours live in one place: `src/index.css`.
- **Mock data + api/ folder**: pages call functions like `getPitch()`. Today they return fake data; later Raghav makes them call the real database. Pages don't change.
- **Routes** (`App.tsx`) = which URL shows which page. `RequireRole` hides pages from other roles, but real security is in the database.
- **Context** (`useAuth()`) = share "who is logged in" with every page without passing props everywhere.
