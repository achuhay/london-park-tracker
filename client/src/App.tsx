import { useEffect } from "react";
import { Switch, Route } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import Home from "@/pages/Home";
import Admin from "@/pages/Admin";
import NotFound from "@/pages/not-found";
import ReviewPage from "./pages/ReviewPage";
import Marathon from "@/pages/Marathon";
import Trophies from "@/pages/Trophies";
import Leaderboards from "@/pages/Leaderboards";
import { CelebrationToast } from "@/components/CelebrationToast";
import { useCity } from "@/hooks/use-city";
import { useAuth } from "@/hooks/use-auth"; // Ensure Auth hook is available


// Each city has its own copy of these pages. London is at the top level (as it always has been)
// and at /london; Edinburgh is at /edinburgh.
const CITY_BASES = ["", "/london", "/edinburgh"];

function Router() {
  const city = useCity();
  // key={city.slug}: switching city starts the page afresh (map position, filters, planned route)
  return (
    <Switch>
      {CITY_BASES.map((base) => (
        <Route key={base || "/"} path={base || "/"}><Home key={city.slug} /></Route>
      ))}
      <Route path="/review">
        <ReviewPage />
      </Route>
      <Route path="/admin" component={Admin} />
      {CITY_BASES.map((base) => <Route key={`${base}/marathon`} path={`${base}/marathon`} component={Marathon} />)}
      {CITY_BASES.map((base) => <Route key={`${base}/trophies`} path={`${base}/trophies`} component={Trophies} />)}
      {CITY_BASES.map((base) => <Route key={`${base}/leaderboards`} path={`${base}/leaderboards`} component={Leaderboards} />)}
      {/* 
        Note: Login/Logout handled by Replit Auth API routes directly:
        /api/login
        /api/logout
        We don't need client-side routes for them.
      */}
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  const city = useCity();
  useEffect(() => {
    document.title = `Detour | ${city.challengeName}`;
  }, [city]);

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Router />
        <Toaster />
        <CelebrationToast key={city.slug} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
